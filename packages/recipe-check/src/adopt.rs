//! Adopt a plain Recipe under a new name.
//!
//! A catalog template is itself a valid, runnable Recipe rather than a bag of
//! placeholders, so a host starting from one adopts it instead of rendering
//! it: everything identifying the template is written over, and nothing else
//! is touched. I/O-free like the rest of this crate: a [`RecipeFiles`]
//! snapshot of the checkout in, the adopted snapshot out.
//!
//! [`adopt_recipe`] replaces exactly:
//!
//! - `package.json` `name` with the new name, and `version` with `0.1.0`;
//! - `package.json` `description` with the given description, only when given;
//! - the manifest's `name:` and `path:`, and its `description:` when given,
//!   moving it to `.introspection/<name>.yaml`;
//! - in the package's `README.md`, each whole-token occurrence of the
//!   template's own `name:` with the new name;
//! - the manifest's `runtime.github.repositories`, only when repositories are
//!   given.
//!
//! The template's `.git` is dropped: its history and origin are never the new
//! Recipe's. Edits are textual, so comments, key order and formatting the
//! template's author wrote survive.

use serde_json::Value as JsonValue;

use crate::template::{validate_output, validate_path, TemplateError};
use crate::{RecipeFile, RecipeFiles};

/// Where a Recipe keeps its Runtime manifest.
pub const MANIFEST_DIR: &str = ".introspection";

/// Longest Recipe name. The manifest filename stem is the Runtime identity, so
/// this tracks what the platform accepts for a slug.
pub const MAX_NAME_LEN: usize = 63;

/// The version a new Recipe starts at, whatever the template had reached.
pub const INITIAL_VERSION: &str = "0.1.0";

/// What [`adopt_recipe`] writes besides the name.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct AdoptOptions {
    /// One line of prose for the manifest and `package.json`. Left out, the
    /// template's own descriptions stay.
    pub description: Option<String>,
    /// Where the Recipe sits in its repository, relative to the repository
    /// root; `None` or `"."` when the checkout is the repository. The
    /// manifest's `path:` is rebased onto it, and the host then moves
    /// `.introspection/<name>.yaml` to the repository root.
    pub recipe_path: Option<String>,
    /// `owner/name` repositories to write into `runtime.github.repositories`,
    /// replacing any listed there. `None` leaves the manifest's grant alone.
    pub repositories: Option<Vec<String>>,
}

/// Adopt the checkout in `files` as the Recipe `name`.
///
/// A checkout with no manifest has only its root `package.json` adopted, and
/// the host writes whatever manifest it would write for a new Recipe; asking
/// for repositories then is refused, since there is no manifest to grant them
/// in. A checkout with more than one manifest is refused rather than guessed.
pub fn adopt_recipe(
    files: &RecipeFiles,
    name: &str,
    options: &AdoptOptions,
) -> Result<RecipeFiles, TemplateError> {
    let name = validate_name(name)?;
    let description = options
        .description
        .as_deref()
        .map(validate_description)
        .transpose()?;
    let repositories = options
        .repositories
        .as_deref()
        .map(validate_repositories)
        .transpose()?;
    let recipe_path = match options.recipe_path.as_deref().map(str::trim) {
        None | Some("" | ".") => ".".to_string(),
        Some(path) => {
            let path = path.trim_end_matches('/');
            validate_path(path)?;
            path.to_string()
        }
    };

    let mut out = RecipeFiles {
        files: files
            .files
            .iter()
            .filter(|file| !within(&file.path, ".git"))
            .cloned()
            .collect(),
        directories: files
            .directories
            .iter()
            .filter(|directory| !within(directory, ".git"))
            .cloned()
            .collect(),
    };

    let Some(existing) = sole_manifest(&out)? else {
        if repositories.is_some() {
            return Err(TemplateError::new(
                "the Recipe has no Runtime manifest to grant repositories in",
            ));
        }
        // Nothing to adopt, so the package can only be at the checkout root.
        adopt_package_file(&mut out, "package.json", &name, description.as_deref())?;
        validate_output(&out)?;
        return Ok(out);
    };

    let text = read(&out, &existing)?;
    let mut adopted = adopt_manifest(text, &name, &recipe_path, description.as_deref())
        .map_err(|error| TemplateError::new(format!("adopting {existing}: {error}")))?;
    if let Some(repositories) = &repositories {
        adopted.text = grant_repositories(&adopted.text, repositories)
            .map_err(|error| TemplateError::new(format!("adopting {existing}: {error}")))?;
    }

    // The template's copy of its manifest, and anything beside it, would leave
    // the Recipe answering to the template's Runtime name as well as its own.
    let manifest_path = format!("{MANIFEST_DIR}/{name}.yaml");
    out.files.retain(|file| !within(&file.path, MANIFEST_DIR));
    out.directories
        .retain(|directory| !within(directory, MANIFEST_DIR));
    out.files
        .push(RecipeFile::new(manifest_path, adopted.text.as_str()));

    let package_dir = normalize_dir(&adopted.package_dir);
    validate_path(&in_dir(&package_dir, "package.json"))?;
    adopt_package_file(
        &mut out,
        &in_dir(&package_dir, "package.json"),
        &name,
        description.as_deref(),
    )?;
    adopt_readme_file(
        &mut out,
        &in_dir(&package_dir, "README.md"),
        &adopted.template_name,
        &name,
    )?;
    validate_output(&out)?;
    Ok(out)
}

/// The name is three things that must agree: the directory, the manifest
/// `name`, and the manifest filename stem, which the platform treats as the
/// Runtime identity.
pub fn validate_name(value: &str) -> Result<String, TemplateError> {
    let value = value.trim();
    // An empty name is almost always an unset shell variable rather than a
    // rejected spelling, so name the real cause.
    if value.is_empty() {
        return Err(TemplateError::new(
            "Recipe name is empty; pass a name (an unset shell variable expands to nothing)",
        ));
    }
    // Length is reported on its own: answering a 64-character lowercase name
    // with the spelling rule describes a rule it already follows.
    let length = value.chars().count();
    if length > MAX_NAME_LEN {
        return Err(TemplateError::new(format!(
            "`{}` is {length} characters. Recipe names must be {MAX_NAME_LEN} or fewer.",
            elide(value, MAX_NAME_LEN)
        )));
    }
    let valid = value.split('-').all(|part| {
        !part.is_empty()
            && part
                .bytes()
                .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit())
    });
    if !valid {
        return Err(TemplateError::new(format!(
            "`{value}` is not a valid Recipe name.\n\
             Use lowercase letters, numbers, and single hyphens — for example `support-agent`."
        )));
    }
    Ok(value.to_string())
}

/// A description is one line of prose, so an empty one is a mistake.
fn validate_description(value: &str) -> Result<String, TemplateError> {
    let value = value.trim();
    if value.is_empty() {
        return Err(TemplateError::new(
            "the description is empty. Describe the Recipe in one line, or leave it out.",
        ));
    }
    Ok(value.to_string())
}

/// Each repository as `owner/name`, in the order given, once each.
fn validate_repositories(values: &[String]) -> Result<Vec<String>, TemplateError> {
    let mut out: Vec<String> = Vec::with_capacity(values.len());
    for value in values {
        let value = value.trim();
        let shaped = value.split_once('/').is_some_and(|(owner, repo)| {
            !owner.is_empty()
                && !owner.starts_with('-')
                && owner
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
                && !repo.is_empty()
                && !matches!(repo, "." | "..")
                && repo
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.'))
        });
        if !shaped {
            return Err(TemplateError::new(format!(
                "`{}` is not a repository. Name it as `owner/name` — for example `acme/api`.",
                elide(value, 80)
            )));
        }
        if !out.iter().any(|seen| seen == value) {
            out.push(value.to_string());
        }
    }
    Ok(out)
}

fn elide(text: &str, limit: usize) -> String {
    let count = text.chars().count();
    if count <= limit {
        return text.to_string();
    }
    let kept: String = text.chars().take(limit).collect();
    format!("{kept}… ({} more characters)", count - limit)
}

/// Whether `path` is `root` or lies under it.
fn within(path: &str, root: &str) -> bool {
    path == root
        || path
            .strip_prefix(root)
            .is_some_and(|rest| rest.starts_with('/'))
}

fn normalize_dir(dir: &str) -> String {
    let mut dir = dir.trim();
    while let Some(rest) = dir.strip_prefix("./") {
        dir = rest;
    }
    match dir.trim_end_matches('/') {
        "" | "." => ".".to_string(),
        dir => dir.to_string(),
    }
}

fn in_dir(dir: &str, file: &str) -> String {
    match dir {
        "." => file.to_string(),
        dir => format!("{dir}/{file}"),
    }
}

fn read<'a>(files: &'a RecipeFiles, path: &str) -> Result<&'a str, TemplateError> {
    files
        .files
        .iter()
        .find(|file| file.path == path)
        .and_then(|file| file.content.as_deref())
        .ok_or_else(|| TemplateError::new(format!("{path} was not read")))
}

/// The checkout's one Runtime manifest, if it has exactly one.
///
/// Ambiguity is refused rather than guessed: picking one of several would give
/// the Recipe one template's deployment facts and silently drop the rest.
fn sole_manifest(files: &RecipeFiles) -> Result<Option<String>, TemplateError> {
    let prefix = format!("{MANIFEST_DIR}/");
    let mut found: Vec<&str> = files
        .files
        .iter()
        .map(|file| file.path.as_str())
        .filter(|path| {
            path.strip_prefix(&prefix).is_some_and(|rest| {
                !rest.contains('/') && (rest.ends_with(".yaml") || rest.ends_with(".yml"))
            })
        })
        .collect();
    found.sort_unstable();
    match found.as_slice() {
        [] => Ok(None),
        [one] => Ok(Some((*one).to_string())),
        _ => Err(TemplateError::new(format!(
            "{MANIFEST_DIR} declares {} Recipes, so there is no single one to adopt.\n\
             Clone the template directly and choose.",
            found.len()
        ))),
    }
}

/// A template manifest rewritten for this Recipe, with what it said before.
#[derive(Debug)]
struct AdoptedManifest {
    text: String,
    /// The checkout-relative directory holding the package, from `path:`.
    package_dir: String,
    /// The template's own Runtime slug, from `name:`.
    template_name: String,
}

/// Rewrite the template's manifest to name this Recipe, changing nothing else
/// but the `description:` given.
///
/// Rewritten line by line so that resource requests, the template's
/// description when none was given, and anything else it declares survive
/// verbatim; a YAML round trip would reorder and reflow keys nobody asked to
/// change.
///
/// `path:` is rebased rather than copied, because it is relative to the
/// template's repository root while this Recipe may be landing in a
/// subdirectory of a repository that already exists.
fn adopt_manifest(
    text: &str,
    name: &str,
    recipe_path: &str,
    description: Option<&str>,
) -> Result<AdoptedManifest, TemplateError> {
    let mut package_dir = ".".to_string();
    let mut template_name = None;
    let mut pathed = false;
    let described = text.lines().any(|line| line.starts_with("description:"));
    let mut out = String::with_capacity(text.len());

    let mut lines = text.lines().peekable();
    while let Some(line) = lines.next() {
        if let Some(value) = line.strip_prefix("name:") {
            let (value, comment) = split_yaml_comment(value);
            template_name = Some(value.trim_matches(['"', '\'']).to_string());
            out.push_str(&format!("name: {name}{comment}\n"));
        } else if let Some(value) = line.strip_prefix("path:") {
            let (value, comment) = split_yaml_comment(value);
            package_dir = value.trim_matches(['"', '\'']).to_string();
            out.push_str(&format!(
                "path: {}{comment}\n",
                rebase(recipe_path, &package_dir)
            ));
            pathed = true;
            if let (false, Some(description)) = (described, description) {
                out.push_str(&format!("description: {}\n", yaml_string(description)));
            }
        } else if let (Some(value), Some(description)) =
            (line.strip_prefix("description:"), description)
        {
            out.push_str(&format!("description: {}\n", yaml_string(description)));
            skip_scalar_rest(value, &mut lines);
        } else {
            out.push_str(line);
            out.push('\n');
        }
    }

    let Some(template_name) = template_name.filter(|_| pathed) else {
        return Err(TemplateError::new(
            "a Recipe manifest needs both `name:` and `path:`",
        ));
    };
    Ok(AdoptedManifest {
        text: out,
        package_dir,
        template_name,
    })
}

/// Consume the lines a scalar starting with `value` goes on over.
///
/// A block, plain or quoted scalar continues on indented lines; a quoted one
/// also runs to its closing quote, wherever that is. A blank line belongs to
/// the value only when an indented one follows it, so the gap before the next
/// key survives.
fn skip_scalar_rest<'a, I>(value: &str, lines: &mut std::iter::Peekable<I>)
where
    I: Iterator<Item = &'a str> + Clone,
{
    let value = value.trim();
    let mut open = value
        .chars()
        .next()
        .filter(|quote| matches!(quote, '"' | '\'') && !closes_quote(&value[1..], *quote));
    let indented = |line: &str| line.starts_with([' ', '\t']);
    while let Some(&next) = lines.peek() {
        let continues = open.is_some()
            || indented(next)
            || (next.trim().is_empty()
                && lines
                    .clone()
                    .find(|line| !line.trim().is_empty())
                    .is_some_and(indented));
        if !continues {
            break;
        }
        if open.is_some_and(|quote| closes_quote(next, quote)) {
            open = None;
        }
        lines.next();
    }
}

/// `value` as a YAML double-quoted string. Always quoted, because a plain
/// scalar is read as whatever it looks like: `null`, `true` and `123` would not
/// be strings, and a colon, a leading dash or a newline would change the
/// manifest's shape. A JSON string is a valid YAML double-quoted scalar.
fn yaml_string(value: &str) -> String {
    JsonValue::from(value).to_string()
}

/// Whether `text` ends a scalar opened by `quote`: an unescaped `"` for a
/// double-quoted one, a `'` not doubled into `''` for a single-quoted one.
fn closes_quote(text: &str, quote: char) -> bool {
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        match (quote, c) {
            ('"', '\\') => {
                chars.next();
            }
            ('\'', '\'') if chars.peek() == Some(&'\'') => {
                chars.next();
            }
            _ if c == quote => return true,
            _ => {}
        }
    }
    false
}

/// Split a one-line YAML scalar from the comment after it: the trimmed
/// scalar, and the comment with the space before it, or `""`.
///
/// A `#` starts a comment only after whitespace and outside quotes, so
/// `name: coding-agent # Runtime identity` is the slug `coding-agent` while
/// `"a # b"` and `a#b` are kept whole.
fn split_yaml_comment(value: &str) -> (&str, &str) {
    let start = value.len() - value.trim_start().len();
    let body = &value[start..];
    let scan_from = quoted_len(body);
    let comment = body[scan_from..]
        .char_indices()
        .find(|&(at, c)| {
            c == '#'
                && value[..start + scan_from + at]
                    .chars()
                    .next_back()
                    .is_some_and(char::is_whitespace)
        })
        .map(|(at, _)| scan_from + at);
    match comment {
        Some(at) => {
            let scalar = body[..at].trim_end();
            // With no scalar, the space before the comment is still the
            // comment's, so the rewritten line keeps it apart from the value.
            let end = if scalar.is_empty() {
                0
            } else {
                start + scalar.len()
            };
            (scalar, &value[end..])
        }
        None => (body.trim_end(), ""),
    }
}

/// The length of the quoted scalar `body` opens with, or 0 when unquoted: only
/// what follows the closing quote can be a comment.
fn quoted_len(body: &str) -> usize {
    let Some(quote @ ('"' | '\'')) = body.chars().next() else {
        return 0;
    };
    let bytes = body.as_bytes();
    let mut at = 1;
    while at < bytes.len() {
        match bytes[at] {
            b'\\' if quote == '"' => at += 1,
            b'\'' if quote == '\'' && bytes.get(at + 1) == Some(&b'\'') => at += 1,
            byte if byte == quote as u8 => {
                at += 1;
                break;
            }
            _ => {}
        }
        at += 1;
    }
    at.min(body.len())
}

/// Compose where the Recipe sits in the repository with where the package sits
/// inside the template checkout.
fn rebase(recipe_path: &str, package_dir: &str) -> String {
    match (recipe_path, package_dir) {
        (".", inner) => inner.to_string(),
        (outer, ".") => outer.to_string(),
        (outer, inner) => format!("{}/{}", outer.trim_end_matches('/'), inner),
    }
}

/// Write `repositories` into the manifest's `runtime.github.repositories`.
///
/// Edited line by line where the manifest is in block style, so its comments
/// and layout survive; the edit is then parsed back and compared with the
/// intended document, and anything it cannot place exactly (a flow-style
/// `runtime: {...}`, say) is reserialized instead.
fn grant_repositories(text: &str, repositories: &[String]) -> Result<String, TemplateError> {
    let parse = |text: &str| -> Result<JsonValue, TemplateError> {
        serde_saphyr::from_str(text)
            .map_err(|error| TemplateError::new(format!("parsing the manifest: {error}")))
    };
    let mut expected = parse(text)?;
    let manifest = expected
        .as_object_mut()
        .ok_or_else(|| TemplateError::new("the manifest is not a mapping"))?;
    let runtime = child_mapping(manifest, "runtime")?;
    let github = child_mapping(runtime, "github")?;
    github.insert(
        "repositories".to_string(),
        JsonValue::from(repositories.to_vec()),
    );

    if let Some(edited) = edit_repositories(text, repositories) {
        if parse(&edited).is_ok_and(|parsed| parsed == expected) {
            return Ok(edited);
        }
    }
    serde_saphyr::to_string(&expected)
        .map_err(|error| TemplateError::new(format!("serializing the manifest: {error}")))
}

/// The mapping under `key`, created when absent or null.
fn child_mapping<'a>(
    parent: &'a mut serde_json::Map<String, JsonValue>,
    key: &str,
) -> Result<&'a mut serde_json::Map<String, JsonValue>, TemplateError> {
    let entry = parent
        .entry(key.to_string())
        .or_insert_with(|| JsonValue::Object(serde_json::Map::new()));
    if entry.is_null() {
        *entry = JsonValue::Object(serde_json::Map::new());
    }
    entry
        .as_object_mut()
        .ok_or_else(|| TemplateError::new(format!("`{key}` is not a mapping")))
}

fn indent_of(line: &str) -> usize {
    line.len() - line.trim_start_matches(' ').len()
}

/// A line that carries a key or an item, rather than a blank or a comment.
fn is_content(line: &str) -> bool {
    let trimmed = line.trim();
    !trimmed.is_empty() && !trimmed.starts_with('#')
}

/// The `key:` line among `lines[from..to]` at exactly `indent`, with nothing
/// after its colon but a comment. `Err` when the key holds an inline value.
fn find_block_key(
    lines: &[String],
    range: std::ops::Range<usize>,
    indent: usize,
    key: &str,
) -> Result<Option<usize>, ()> {
    for at in range {
        let line = &lines[at];
        if !is_content(line) || indent_of(line) != indent {
            continue;
        }
        let Some(value) = line[indent..]
            .strip_prefix(key)
            .and_then(|rest| rest.strip_prefix(':'))
        else {
            continue;
        };
        return match split_yaml_comment(value).0 {
            "" => Ok(Some(at)),
            _ => Err(()),
        };
    }
    Ok(None)
}

/// Where the block under the key at `at` ends, and its children's indent.
fn block_extent(lines: &[String], at: usize) -> (usize, Option<usize>) {
    let parent = indent_of(&lines[at]);
    let mut end = at + 1;
    let mut last = at + 1;
    let mut child = None;
    while end < lines.len() {
        let line = &lines[end];
        if is_content(line) {
            let indent = indent_of(line);
            if indent <= parent {
                break;
            }
            child.get_or_insert(indent);
            last = end + 1;
        } else if !line.trim().is_empty() && indent_of(line) <= parent {
            break;
        }
        end += 1;
    }
    (last, child)
}

fn repositories_block(indent: usize, repositories: &[String]) -> Vec<String> {
    let pad = " ".repeat(indent);
    if repositories.is_empty() {
        return vec![format!("{pad}repositories: []")];
    }
    let mut block = vec![format!("{pad}repositories:")];
    block.extend(
        repositories
            .iter()
            .map(|repository| format!("{pad}  - {repository}")),
    );
    block
}

/// The block-style edit, or `None` where the manifest's shape needs a
/// reserialization instead.
fn edit_repositories(text: &str, repositories: &[String]) -> Option<String> {
    let mut lines: Vec<String> = text.lines().map(str::to_string).collect();
    let runtime = find_block_key(&lines, 0..lines.len(), 0, "runtime").ok()?;
    let Some(runtime) = runtime else {
        lines.push("runtime:".to_string());
        lines.push("  github:".to_string());
        lines.extend(repositories_block(4, repositories));
        return Some(lines.join("\n") + "\n");
    };
    let (runtime_end, child) = block_extent(&lines, runtime);
    let child = child.unwrap_or(2);
    let Some(github) = find_block_key(&lines, runtime + 1..runtime_end, child, "github").ok()?
    else {
        let mut block = vec![format!("{}github:", " ".repeat(child))];
        block.extend(repositories_block(child + 2, repositories));
        lines.splice(runtime_end..runtime_end, block);
        return Some(lines.join("\n") + "\n");
    };
    let (github_end, grandchild) = block_extent(&lines, github);
    let grandchild = grandchild.unwrap_or(child + 2);
    match find_block_key(&lines, github + 1..github_end, grandchild, "repositories") {
        Ok(None) => {
            lines.splice(
                github + 1..github + 1,
                repositories_block(grandchild, repositories),
            );
        }
        Ok(Some(at)) => {
            // A block sequence may sit at its key's own indent, so `- ` lines
            // there belong to it too. Blanks and comments after the last item
            // are the next key's.
            let mut end = at + 1;
            for (next, line) in lines.iter().enumerate().take(github_end).skip(at + 1) {
                if !is_content(line) {
                    continue;
                }
                let indent = indent_of(line);
                let item = indent == grandchild && line.trim_start().starts_with('-');
                if indent <= grandchild && !item {
                    break;
                }
                end = next + 1;
            }
            let (_, comment) = split_yaml_comment(
                lines[at][grandchild..]
                    .strip_prefix("repositories:")
                    .unwrap_or_default(),
            );
            let mut block = repositories_block(grandchild, repositories);
            block[0].push_str(comment);
            lines.splice(at..end, block);
        }
        // An inline list or a flow mapping: reserialize.
        Err(()) => return None,
    }
    Some(lines.join("\n") + "\n")
}

fn adopt_package_file(
    files: &mut RecipeFiles,
    path: &str,
    name: &str,
    description: Option<&str>,
) -> Result<(), TemplateError> {
    // A checkout without a package is not this function's to invent one for;
    // the checker reports that far better than an adoption can.
    let Some(file) = files.files.iter_mut().find(|file| file.path == path) else {
        return Ok(());
    };
    let contents = file
        .content
        .as_deref()
        .ok_or_else(|| TemplateError::new(format!("{path} was not read")))?;
    file.content = Some(adopt_package(contents, path, name, description)?);
    Ok(())
}

/// Point `package.json` at the new Recipe: its `name`, a fresh `version`, and
/// the `description` given.
///
/// Rewrites the values in place rather than reserialising: a JSON round trip
/// reorders keys and reflows the file, so the first diff of the new Recipe
/// would be noise nobody wrote. Each value is found through its top-level key,
/// so a template whose name also appears in some other string, or a nested
/// `"name"` such as an author's, is never rewritten.
///
/// A key the template lacks stays absent, except a `description` given, which
/// goes after `name`.
fn adopt_package(
    contents: &str,
    path: &str,
    name: &str,
    description: Option<&str>,
) -> Result<String, TemplateError> {
    serde_json::from_str::<JsonValue>(contents)
        .map_err(|error| TemplateError::new(format!("parsing {path}: {error}")))?;

    let mut out = contents.to_string();
    out = set_package_string(&out, "name", name).unwrap_or(out);
    out = set_package_string(&out, "version", INITIAL_VERSION).unwrap_or(out);
    if let Some(description) = description {
        // Whatever the template left there, `null` included, is replaced:
        // inserting beside it would leave the key twice.
        out = replace_package_value(&out, "description", description)
            .or_else(|| insert_after_package_key(&out, "name", "description", description))
            .unwrap_or(out);
    }
    // The edits are textual, so prove they left valid JSON behind.
    serde_json::from_str::<JsonValue>(&out)
        .map_err(|error| TemplateError::new(format!("rewriting {path}: {error}")))?;
    Ok(out)
}

/// Where a top-level key of a JSON object sits in its source text.
struct KeySpan {
    /// Byte offset of the key's opening quote.
    key_start: usize,
    /// The value's bytes, quotes included when it is a string.
    value: std::ops::Range<usize>,
    value_is_string: bool,
}

fn string_end(bytes: &[u8], start: usize) -> usize {
    let mut at = start + 1;
    while bytes[at] != b'"' {
        at += if bytes[at] == b'\\' { 2 } else { 1 };
    }
    at + 1
}

fn skip_space(bytes: &[u8], mut at: usize) -> usize {
    while at < bytes.len() && bytes[at].is_ascii_whitespace() {
        at += 1;
    }
    at
}

/// The end of a non-string value starting at `start`: the `,` or closing
/// bracket that ends it at its own depth, trailing space excluded.
fn value_end(contents: &str, start: usize) -> usize {
    let bytes = contents.as_bytes();
    let mut end = start;
    let mut nested = 0usize;
    loop {
        match bytes[end] {
            b'"' => {
                end = string_end(bytes, end);
                continue;
            }
            b'{' | b'[' => nested += 1,
            b'}' | b']' if nested == 0 => break,
            b'}' | b']' => nested -= 1,
            b',' if nested == 0 => break,
            _ => {}
        }
        end += 1;
    }
    start + contents[start..end].trim_end().len()
}

/// Find a top-level key of the JSON object in `contents`, which must be valid.
fn find_package_key(contents: &str, key: &str) -> Option<KeySpan> {
    let bytes = contents.as_bytes();
    let mut depth = 0usize;
    let mut at = 0;
    while at < bytes.len() {
        match bytes[at] {
            b'{' | b'[' => depth += 1,
            b'}' | b']' => depth = depth.saturating_sub(1),
            b'"' => {
                let end = string_end(bytes, at);
                let colon = skip_space(bytes, end);
                let is_key = depth == 1 && bytes.get(colon) == Some(&b':');
                if is_key
                    && serde_json::from_str::<String>(&contents[at..end])
                        .ok()
                        .as_deref()
                        == Some(key)
                {
                    let value_start = skip_space(bytes, colon + 1);
                    let value_is_string = bytes[value_start] == b'"';
                    let end = if value_is_string {
                        string_end(bytes, value_start)
                    } else {
                        value_end(contents, value_start)
                    };
                    return Some(KeySpan {
                        key_start: at,
                        value: value_start..end,
                        value_is_string,
                    });
                }
                at = end;
                continue;
            }
            _ => {}
        }
        at += 1;
    }
    None
}

/// Replace the string value of a top-level key, if it has one.
fn set_package_string(contents: &str, key: &str, value: &str) -> Option<String> {
    find_package_key(contents, key).filter(|span| span.value_is_string)?;
    replace_package_value(contents, key, value)
}

/// Replace the value of a top-level key with a string, whatever it held.
fn replace_package_value(contents: &str, key: &str, value: &str) -> Option<String> {
    let span = find_package_key(contents, key)?;
    Some(format!(
        "{}{}{}",
        &contents[..span.value.start],
        JsonValue::from(value),
        &contents[span.value.end..]
    ))
}

/// Add a string entry right after the string value of `anchor`, indented and
/// separated the way the anchor is.
fn insert_after_package_key(
    contents: &str,
    anchor: &str,
    key: &str,
    value: &str,
) -> Option<String> {
    let span = find_package_key(contents, anchor).filter(|span| span.value_is_string)?;
    let line_start = contents[..span.key_start]
        .rfind('\n')
        .map_or(0, |at| at + 1);
    let indent = &contents[line_start..span.key_start];
    let separator = if indent.trim().is_empty() {
        format!("\n{indent}")
    } else {
        " ".to_string()
    };
    Some(format!(
        "{},{separator}{}: {}{}",
        &contents[..span.value.end],
        JsonValue::from(key),
        JsonValue::from(value),
        &contents[span.value.end..]
    ))
}

/// Rename the template's Runtime slug in the package README.
///
/// A README is prose, so only whole tokens move: `template` is replaced where
/// it is not touching `[A-Za-z0-9_-]`, which renames `--runtime coding-agent`
/// and `.introspection/coding-agent.yaml` but leaves `pi-coding-agent` alone.
fn adopt_readme_file(
    files: &mut RecipeFiles,
    path: &str,
    template: &str,
    name: &str,
) -> Result<(), TemplateError> {
    if template.is_empty() || template == name {
        return Ok(());
    }
    let Some(file) = files.files.iter_mut().find(|file| file.path == path) else {
        return Ok(());
    };
    let contents = file
        .content
        .as_deref()
        .ok_or_else(|| TemplateError::new(format!("{path} was not read")))?;
    file.content = Some(replace_token(contents, template, name));
    Ok(())
}

/// `text` with each whole-token occurrence of `from` replaced by `to`.
fn replace_token(text: &str, from: &str, to: &str) -> String {
    let joins = |byte: u8| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-');
    let bytes = text.as_bytes();
    let mut out = String::with_capacity(text.len());
    let mut copied = 0;
    for (at, _) in text.match_indices(from) {
        let end = at + from.len();
        let before = at.checked_sub(1).map(|i| bytes[i]);
        let after = bytes.get(end).copied();
        if at < copied || before.is_some_and(joins) || after.is_some_and(joins) {
            continue;
        }
        out.push_str(&text[copied..at]);
        out.push_str(to);
        copied = end;
    }
    out.push_str(&text[copied..]);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn snapshot(files: &[(&str, &str)]) -> RecipeFiles {
        RecipeFiles {
            files: files
                .iter()
                .map(|(path, content)| RecipeFile::new(*path, *content))
                .collect(),
            directories: Vec::new(),
        }
    }

    fn content<'a>(files: &'a RecipeFiles, path: &str) -> Option<&'a str> {
        files
            .files
            .iter()
            .find(|file| file.path == path)
            .and_then(|file| file.content.as_deref())
    }

    fn paths(files: &RecipeFiles) -> Vec<&str> {
        files.files.iter().map(|file| file.path.as_str()).collect()
    }

    fn adopt(files: &RecipeFiles, name: &str) -> RecipeFiles {
        adopt_recipe(files, name, &AdoptOptions::default()).expect("adopted")
    }

    fn with_repositories(repositories: &[&str]) -> AdoptOptions {
        AdoptOptions {
            repositories: Some(repositories.iter().map(ToString::to_string).collect()),
            ..AdoptOptions::default()
        }
    }

    fn granted(manifest: &str, repositories: &[&str]) -> String {
        let files = snapshot(&[(".introspection/coding-agent.yaml", manifest)]);
        let out = adopt_recipe(&files, "invoice-triage", &with_repositories(repositories))
            .expect("adopted");
        content(&out, ".introspection/invoice-triage.yaml")
            .expect("manifest")
            .to_string()
    }

    /// template-starter's `package.json`, as the catalog ships it.
    const STARTER_PACKAGE: &str = "{\n  \"name\": \"@introspection-recipes/coding-agent\",\n  \
         \"version\": \"0.1.1\",\n  \"description\": \"A starting point for your coding agent.\",\n  \
         \"author\": { \"name\": \"Introspection\" },\n  \"type\": \"module\"\n}\n";

    fn adopted_package(contents: &str, description: Option<&str>) -> String {
        adopt_package(contents, "package.json", "invoice-triage", description).expect("adopted")
    }

    #[test]
    fn adopting_a_recipe_takes_over_its_identity() {
        let files = snapshot(&[
            (".git/config", "[remote \"origin\"]"),
            (".introspection/coding-agent.yaml", "name: coding-agent\npath: .\n"),
            (
                "package.json",
                "{\n  \"name\": \"@introspection-recipes/coding-agent\",\n  \"version\": \"0.1.1\"\n}\n",
            ),
        ]);

        let out = adopt(&files, "royalty-audit");

        // The template's history and its own copy of the manifest are what
        // would otherwise leave this Recipe answering to the template's name.
        assert_eq!(
            paths(&out),
            ["package.json", ".introspection/royalty-audit.yaml"]
        );
        assert_eq!(
            content(&out, ".introspection/royalty-audit.yaml"),
            Some("name: royalty-audit\npath: .\n")
        );
        let package = content(&out, "package.json").unwrap();
        assert!(package.contains("\"name\": \"royalty-audit\""), "{package}");
        assert!(!package.contains("coding-agent"), "{package}");
        // The template's release history is not the Recipe's.
        assert!(package.contains("\"version\": \"0.1.0\""), "{package}");
    }

    #[test]
    fn adopting_keeps_the_templates_own_deployment_facts() {
        let files = snapshot(&[
            (
                ".introspection/royalty-auditor.yaml",
                "name: royalty-auditor\n\
                 path: recipe\n\
                 description: Starter recipe for verified royalty reconciliation.\n\
                 runtime:\n  \
                 llm_mode: managed\n  \
                 resources:\n    \
                 requests:\n      \
                 cpu: 500m\n",
            ),
            (
                "recipe/package.json",
                "{\n  \"name\": \"@introspection-recipes/royalty-auditor\"\n}\n",
            ),
        ]);

        let out = adopt(&files, "royalty-audit");
        let manifest = content(&out, ".introspection/royalty-audit.yaml").unwrap();
        assert!(manifest.contains("name: royalty-audit\n"), "{manifest}");
        // The package is in `recipe/`, and saying otherwise breaks resolution.
        assert!(manifest.contains("path: recipe\n"), "{manifest}");
        assert!(manifest.contains("cpu: 500m"), "{manifest}");
        assert!(manifest.contains("llm_mode: managed"), "{manifest}");
        assert!(
            manifest.contains("description: Starter recipe"),
            "{manifest}"
        );
        // The package.json that needed renaming was the nested one.
        let package = content(&out, "recipe/package.json").unwrap();
        assert!(package.contains("\"name\": \"royalty-audit\""), "{package}");
    }

    #[test]
    fn a_nested_recipe_rebases_the_templates_path() {
        let adopted =
            adopt_manifest("name: t\npath: recipe\n", "billing", "apps/billing", None).unwrap();
        assert!(
            adopted.text.contains("path: apps/billing/recipe"),
            "{adopted:?}"
        );
        assert_eq!(adopted.package_dir, "recipe");
        assert_eq!(adopted.template_name, "t");

        assert_eq!(rebase(".", "recipe"), "recipe");
        assert_eq!(rebase("apps/billing", "."), "apps/billing");
        assert_eq!(rebase(".", "."), ".");

        let files = snapshot(&[(".introspection/t.yaml", "name: t\npath: .\n")]);
        let options = AdoptOptions {
            recipe_path: Some("apps/billing/".to_string()),
            ..AdoptOptions::default()
        };
        let out = adopt_recipe(&files, "billing", &options).unwrap();
        assert_eq!(
            content(&out, ".introspection/billing.yaml"),
            Some("name: billing\npath: apps/billing\n")
        );
    }

    #[test]
    fn an_ambiguous_recipe_is_refused_rather_than_guessed() {
        let files = snapshot(&[
            (".introspection/one.yaml", "name: one\npath: .\n"),
            (".introspection/two.yml", "name: two\npath: .\n"),
        ]);
        let error = adopt_recipe(&files, "x", &AdoptOptions::default()).unwrap_err();
        assert!(error.message().contains("declares 2 Recipes"), "{error}");
    }

    #[test]
    fn a_manifest_needs_a_name_and_a_path() {
        let files = snapshot(&[(".introspection/t.yaml", "name: t\n")]);
        let error = adopt_recipe(&files, "x", &AdoptOptions::default()).unwrap_err();
        assert!(error.message().contains("needs both"), "{error}");
    }

    #[test]
    fn unread_identity_documents_are_refused() {
        let mut files = snapshot(&[(".introspection/t.yaml", "name: t\npath: .\n")]);
        files.files.push(RecipeFile::unread("package.json"));
        let error = adopt_recipe(&files, "x", &AdoptOptions::default()).unwrap_err();
        assert_eq!(error.message(), "package.json was not read");
    }

    #[test]
    fn files_it_does_not_adopt_pass_through_unread() {
        let mut files = snapshot(&[(".introspection/t.yaml", "name: t\npath: .\n")]);
        files.files.push(RecipeFile::unread("logo.png"));
        files.directories.push("empty".to_string());
        files.directories.push(".git/refs".to_string());
        let out = adopt(&files, "x");
        assert!(out.files.contains(&RecipeFile::unread("logo.png")));
        assert_eq!(out.directories, ["empty"]);
    }

    #[test]
    fn invalid_names_are_refused_as_the_cli_refuses_them() {
        let files = snapshot(&[(".introspection/t.yaml", "name: t\npath: .\n")]);
        let refused = |name: &str| {
            adopt_recipe(&files, name, &AdoptOptions::default())
                .unwrap_err()
                .message()
                .to_string()
        };
        assert!(refused("  ").contains("is empty"));
        for name in ["Support", "a--b", "-a", "a-", "a_b", "a/b", "über"] {
            assert!(
                refused(name).contains("is not a valid Recipe name"),
                "{name}"
            );
        }
        let long = "a".repeat(MAX_NAME_LEN + 1);
        assert_eq!(
            refused(&long),
            format!(
                "`{}… (1 more characters)` is 64 characters. Recipe names must be 63 or fewer.",
                "a".repeat(MAX_NAME_LEN)
            )
        );
        // Surrounding space is trimmed, as on the command line.
        let out = adopt(&files, " support-agent ");
        assert!(paths(&out).contains(&".introspection/support-agent.yaml"));
    }

    #[test]
    fn an_empty_description_is_refused() {
        let files = snapshot(&[(".introspection/t.yaml", "name: t\npath: .\n")]);
        let options = AdoptOptions {
            description: Some(" ".to_string()),
            ..AdoptOptions::default()
        };
        let error = adopt_recipe(&files, "x", &options).unwrap_err();
        assert!(error.message().contains("description is empty"), "{error}");
    }

    #[test]
    fn renaming_a_package_rewrites_the_name_value_not_a_lookalike() {
        assert_eq!(
            adopted_package(
                "{\n  \"name\": \"starter\",\n  \"description\": \"starter\"\n}\n",
                None
            ),
            "{\n  \"name\": \"invoice-triage\",\n  \"description\": \"starter\"\n}\n"
        );
    }

    #[test]
    fn adopting_a_package_rewrites_name_and_version_in_place() {
        assert_eq!(
            adopted_package(STARTER_PACKAGE, None),
            "{\n  \"name\": \"invoice-triage\",\n  \"version\": \"0.1.0\",\n  \
             \"description\": \"A starting point for your coding agent.\",\n  \
             \"author\": { \"name\": \"Introspection\" },\n  \"type\": \"module\"\n}\n"
        );
    }

    #[test]
    fn adopting_a_package_writes_a_given_description() {
        assert_eq!(
            adopted_package(STARTER_PACKAGE, Some("Triage \"urgent\" invoices")),
            "{\n  \"name\": \"invoice-triage\",\n  \"version\": \"0.1.0\",\n  \
             \"description\": \"Triage \\\"urgent\\\" invoices\",\n  \
             \"author\": { \"name\": \"Introspection\" },\n  \"type\": \"module\"\n}\n"
        );
    }

    #[test]
    fn adopting_a_package_invents_only_a_given_description() {
        let bare = "{\n  \"name\": \"starter\",\n  \"private\": true\n}\n";
        assert_eq!(
            adopted_package(bare, None),
            bare.replace("starter", "invoice-triage")
        );
        assert_eq!(
            adopted_package(bare, Some("Triage invoices")),
            "{\n  \"name\": \"invoice-triage\",\n  \"description\": \"Triage invoices\",\n  \
             \"private\": true\n}\n"
        );
        assert_eq!(
            adopted_package("{\"name\":\"starter\"}", Some("Triage")),
            "{\"name\":\"invoice-triage\", \"description\": \"Triage\"}"
        );
    }

    #[test]
    fn a_given_description_replaces_a_non_string_one() {
        for (old, rest) in [
            ("null", ",\n  \"private\": true"),
            ("[\"a\", {\"b\": \"}\"}]", ""),
            ("42", ""),
        ] {
            let contents =
                format!("{{\n  \"name\": \"starter\",\n  \"description\": {old}{rest}\n}}\n");
            assert_eq!(
                adopted_package(&contents, Some("Triage")),
                format!(
                    "{{\n  \"name\": \"invoice-triage\",\n  \"description\": \"Triage\"{rest}\n}}\n"
                ),
                "{old}"
            );
        }
        let null = "{\"name\": \"starter\", \"description\": null}";
        assert_eq!(
            adopted_package(null, None),
            "{\"name\": \"invoice-triage\", \"description\": null}"
        );
    }

    #[test]
    fn a_nested_name_is_not_the_packages() {
        let contents = "{\"author\": {\"name\": \"starter\"}, \"name\": \"starter\"}";
        assert_eq!(
            adopted_package(contents, None),
            "{\"author\": {\"name\": \"starter\"}, \"name\": \"invoice-triage\"}"
        );
    }

    #[test]
    fn invalid_package_json_is_refused() {
        let error = adopt_package("{", "package.json", "x", None).unwrap_err();
        assert!(
            error.message().starts_with("parsing package.json"),
            "{error}"
        );
    }

    #[test]
    fn readme_tokens_are_renamed_only_whole() {
        let readme = "# coding-agent\n\
                      introspection init coding-agent template-starter\n\
                      cd coding-agent\n\
                      introspection local --runtime coding-agent\n\
                      Edit .introspection/coding-agent.yaml.\n\
                      Built on pi-coding-agent; see coding-agents and coding-agent_v2.\n";
        assert_eq!(
            replace_token(readme, "coding-agent", "invoice-triage"),
            "# invoice-triage\n\
             introspection init invoice-triage template-starter\n\
             cd invoice-triage\n\
             introspection local --runtime invoice-triage\n\
             Edit .introspection/invoice-triage.yaml.\n\
             Built on pi-coding-agent; see coding-agents and coding-agent_v2.\n"
        );
        assert_eq!(
            replace_token("coding-agentcoding-agent", "coding-agent", "x"),
            "coding-agentcoding-agent"
        );
        assert_eq!(replace_token("coding-agent", "coding-agent", "x"), "x");
    }

    #[test]
    fn a_manifest_comment_is_not_part_of_the_value() {
        let adopted = adopt_manifest(
            "name: coding-agent # Runtime identity\npath: recipe  # package\n",
            "invoice-triage",
            ".",
            None,
        )
        .unwrap();
        assert_eq!(adopted.template_name, "coding-agent");
        assert_eq!(adopted.package_dir, "recipe");
        assert_eq!(
            adopted.text,
            "name: invoice-triage # Runtime identity\npath: recipe  # package\n"
        );

        for (value, scalar, comment) in [
            (" coding-agent", "coding-agent", ""),
            (" coding-agent  ", "coding-agent", ""),
            (" a#b", "a#b", ""),
            (" a\t# c", "a", "\t# c"),
            (" \"a # b\" # c", "\"a # b\"", " # c"),
            (" 'it''s # x' # c", "'it''s # x'", " # c"),
            (" \"a \\\" # b\"", "\"a \\\" # b\"", ""),
            (" # only", "", " # only"),
        ] {
            assert_eq!(split_yaml_comment(value), (scalar, comment), "{value}");
        }
    }

    #[test]
    fn a_given_description_is_always_a_yaml_string() {
        for (given, written) in [
            ("null", "\"null\""),
            ("true", "\"true\""),
            ("123", "\"123\""),
            ("say \"hi\"", "\"say \\\"hi\\\"\""),
        ] {
            assert_eq!(yaml_string(given), written);
        }
    }

    #[test]
    fn a_replaced_description_takes_all_of_its_lines_along() {
        let replaced = |description: &str| {
            let template =
                format!("name: t\npath: .\n{description}\nruntime:\n  llm_mode: managed\n");
            adopt_manifest(&template, "invoice-triage", ".", Some("Triage"))
                .unwrap()
                .text
        };
        let expected = "name: invoice-triage\npath: .\ndescription: \"Triage\"\n\
                        runtime:\n  llm_mode: managed\n";
        for description in [
            "description: A starting point\n  for your agent.",
            "description: |\n  A starting point\n\n  for your agent.",
            "description: \"A \\\"starting\\\" point\nfor your agent.\"",
            "description: 'It''s a starting point\nfor your agent.'",
        ] {
            assert_eq!(replaced(description), expected, "{description}");
        }

        let spaced = adopt_manifest(
            "name: t\npath: .\ndescription: old\n\nruntime:\n  llm_mode: managed\n",
            "invoice-triage",
            ".",
            Some("Triage"),
        )
        .unwrap();
        assert_eq!(
            spaced.text,
            "name: invoice-triage\npath: .\ndescription: \"Triage\"\n\nruntime:\n  llm_mode: managed\n"
        );
    }

    #[test]
    fn a_given_description_replaces_the_manifests() {
        let template = "name: coding-agent\n\
                        path: .\n\
                        description: >\n  \
                        A starting point\n  \
                        for your coding agent.\n\
                        runtime:\n  \
                        llm_mode: managed\n";
        let kept = adopt_manifest(template, "invoice-triage", ".", None).unwrap();
        assert_eq!(
            kept.text,
            template.replace("name: coding-agent", "name: invoice-triage")
        );

        let replaced =
            adopt_manifest(template, "invoice-triage", ".", Some("Triage invoices")).unwrap();
        assert_eq!(
            replaced.text,
            "name: invoice-triage\npath: .\ndescription: \"Triage invoices\"\n\
             runtime:\n  llm_mode: managed\n"
        );

        // A manifest without one gains it, after `path:`.
        let added = adopt_manifest(
            "name: t\npath: .\n",
            "invoice-triage",
            ".",
            Some("Triage: fast"),
        )
        .unwrap();
        assert_eq!(
            added.text,
            "name: invoice-triage\npath: .\ndescription: \"Triage: fast\"\n"
        );
    }

    #[test]
    fn adopting_template_starter_leaves_no_template_identity_behind() {
        let files = snapshot(&[
            (
                ".introspection/coding-agent.yaml",
                "name: coding-agent\npath: .\ndescription: A starting point for your coding agent.\n",
            ),
            ("package.json", STARTER_PACKAGE),
            (
                "README.md",
                "introspection init coding-agent template-starter\n\
                 cd coding-agent\n\
                 introspection local --runtime coding-agent\n\
                 Uses pi-coding-agent.\n",
            ),
        ]);
        let options = AdoptOptions {
            description: Some("Triage invoices".to_string()),
            ..AdoptOptions::default()
        };

        let out = adopt_recipe(&files, "invoice-triage", &options).unwrap();

        let manifest = content(&out, ".introspection/invoice-triage.yaml").unwrap();
        assert!(
            manifest.contains("description: \"Triage invoices\""),
            "{manifest}"
        );
        let package = content(&out, "package.json").unwrap();
        assert!(
            package.contains("\"name\": \"invoice-triage\""),
            "{package}"
        );
        assert!(package.contains("\"version\": \"0.1.0\""), "{package}");
        assert!(
            package.contains("\"description\": \"Triage invoices\""),
            "{package}"
        );
        assert_eq!(
            content(&out, "README.md"),
            Some(
                "introspection init invoice-triage template-starter\n\
                 cd invoice-triage\n\
                 introspection local --runtime invoice-triage\n\
                 Uses pi-coding-agent.\n"
            )
        );
    }

    #[test]
    fn a_recipe_without_a_manifest_keeps_its_readme() {
        let files = snapshot(&[
            ("package.json", "{\n  \"name\": \"starter\"\n}\n"),
            ("README.md", "# starter\n"),
        ]);
        let out = adopt(&files, "invoice-triage");
        assert_eq!(paths(&out), ["package.json", "README.md"]);
        assert_eq!(content(&out, "README.md"), Some("# starter\n"));
        assert_eq!(
            content(&out, "package.json"),
            Some("{\n  \"name\": \"invoice-triage\"\n}\n")
        );

        // With no manifest there is nothing to grant repositories in.
        let error =
            adopt_recipe(&files, "invoice-triage", &with_repositories(&["acme/api"])).unwrap_err();
        assert!(error.message().contains("no Runtime manifest"), "{error}");
    }

    #[test]
    fn repositories_are_written_beside_the_permissions() {
        let manifest = "name: post-quantum\n\
                        path: .\n\
                        runtime:\n  \
                        llm_mode: managed # the platform's models\n  \
                        github:\n    \
                        # what the agent may change\n    \
                        permissions:\n      \
                        contents: write\n";
        assert_eq!(
            granted(manifest, &["acme/api", "acme/web"]),
            "name: invoice-triage\n\
             path: .\n\
             runtime:\n  \
             llm_mode: managed # the platform's models\n  \
             github:\n    \
             repositories:\n      \
             - acme/api\n      \
             - acme/web\n    \
             # what the agent may change\n    \
             permissions:\n      \
             contents: write\n"
        );
    }

    #[test]
    fn repositories_replace_the_ones_listed() {
        // Including a sequence written at its key's own indent.
        for listed in [
            "    repositories: # granted\n      - acme/old\n      - acme/older\n",
            "    repositories: # granted\n    - acme/old\n",
            "    repositories: [acme/old] # granted\n",
        ] {
            let manifest = format!(
                "name: t\npath: .\nruntime:\n  github:\n{listed}\n    # elevated\n    permissions:\n      contents: write\n"
            );
            let out = granted(&manifest, &["acme/api"]);
            let parsed: JsonValue = serde_saphyr::from_str(&out).unwrap();
            assert_eq!(
                parsed["runtime"]["github"],
                serde_json::json!({
                    "repositories": ["acme/api"],
                    "permissions": {"contents": "write"},
                }),
                "{out}"
            );
            // The block forms are edited in place, comments and all.
            if !listed.contains('[') {
                assert!(
                    out.contains(
                        "    repositories: # granted\n      - acme/api\n\n    # elevated\n"
                    ),
                    "{out}"
                );
            }
        }
    }

    #[test]
    fn repositories_are_granted_without_a_github_block() {
        assert_eq!(
            granted(
                "name: t\npath: .\nruntime:\n  llm_mode: managed\n\n# trailing note\n",
                &["acme/api"]
            ),
            "name: invoice-triage\npath: .\nruntime:\n  llm_mode: managed\n  github:\n    \
             repositories:\n      - acme/api\n\n# trailing note\n"
        );
        assert_eq!(
            granted("name: t\npath: .\n", &["acme/api"]),
            "name: invoice-triage\npath: .\nruntime:\n  github:\n    repositories:\n      - acme/api\n"
        );
        assert_eq!(
            granted("name: t\npath: .\nruntime:\n", &["acme/api"]),
            "name: invoice-triage\npath: .\nruntime:\n  github:\n    repositories:\n      - acme/api\n"
        );
    }

    #[test]
    fn a_flow_style_runtime_is_reserialized() {
        let out = granted(
            "name: t\npath: .\nruntime: { llm_mode: managed, github: { permissions: { contents: write } } }\n",
            &["acme/api"],
        );
        let parsed: JsonValue = serde_saphyr::from_str(&out).unwrap();
        assert_eq!(
            parsed,
            serde_json::json!({
                "name": "invoice-triage",
                "path": ".",
                "runtime": {
                    "llm_mode": "managed",
                    "github": {
                        "permissions": {"contents": "write"},
                        "repositories": ["acme/api"],
                    },
                },
            })
        );
    }

    #[test]
    fn an_empty_list_of_repositories_is_written_empty() {
        let out = granted(
            "name: t\npath: .\nruntime:\n  github:\n    repositories:\n      - acme/old\n",
            &[],
        );
        assert_eq!(
            out,
            "name: invoice-triage\npath: .\nruntime:\n  github:\n    repositories: []\n"
        );
    }

    #[test]
    fn repositories_must_be_owner_and_name() {
        let files = snapshot(&[(".introspection/t.yaml", "name: t\npath: .\n")]);
        for repository in [
            "acme",
            "acme/",
            "/api",
            "acme/api/x",
            "-acme/api",
            "acme/..",
            "acme/a b",
        ] {
            let error = adopt_recipe(&files, "x", &with_repositories(&[repository])).unwrap_err();
            assert!(
                error.message().contains("is not a repository"),
                "{repository}"
            );
        }
        // Repeats collapse to one.
        let out = granted("name: t\npath: .\n", &["acme/api", " acme/api "]);
        assert_eq!(out.matches("acme/api").count(), 1, "{out}");
    }

    #[test]
    fn a_runtime_that_is_not_a_mapping_is_refused() {
        let files = snapshot(&[(
            ".introspection/t.yaml",
            "name: t\npath: .\nruntime: managed\n",
        )]);
        let error = adopt_recipe(&files, "x", &with_repositories(&["acme/api"])).unwrap_err();
        assert!(
            error.message().contains("`runtime` is not a mapping"),
            "{error}"
        );
    }
}
