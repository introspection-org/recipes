use std::collections::BTreeMap;

use introspection_recipe_check::adopt::{adopt_recipe, AdoptOptions};
use introspection_recipe_check::spec::{
    judge_definition_json_schema, parse_judge_definitions, parse_mission_judge_definitions,
    JudgeSource,
};
use introspection_recipe_check::template::{
    ensure_identity, parse_template_manifest, render_template, resolve_variables, VariableValue,
};
use introspection_recipe_check::{check_recipe_files, list_recipe_suggestions, RecipeFiles};
use pyo3::exceptions::PyValueError;
use pyo3::prelude::*;

/// Validate a serialized in-memory Recipe snapshot and return a serialized report.
#[pyfunction]
fn check_recipe_files_json(py: Python<'_>, snapshot_json: &str) -> PyResult<String> {
    let snapshot: RecipeFiles = serde_json::from_str(snapshot_json)
        .map_err(|error| PyValueError::new_err(format!("invalid recipe snapshot: {error}")))?;
    let report = py.detach(move || check_recipe_files(&snapshot));
    serde_json::to_string(&report)
        .map_err(|error| PyValueError::new_err(format!("failed to encode check report: {error}")))
}

/// List a serialized Recipe snapshot's suggestions: its prompt templates
/// marked `suggest`.
#[pyfunction]
fn list_recipe_suggestions_json(py: Python<'_>, snapshot_json: &str) -> PyResult<String> {
    let snapshot: RecipeFiles = serde_json::from_str(snapshot_json)
        .map_err(|error| PyValueError::new_err(format!("invalid recipe snapshot: {error}")))?;
    let suggestions = py.detach(move || list_recipe_suggestions(&snapshot));
    serde_json::to_string(&suggestions)
        .map_err(|error| PyValueError::new_err(format!("failed to encode suggestions: {error}")))
}

/// Parse a serialized `template.yaml` into its manifest.
#[pyfunction]
fn parse_template_manifest_json(manifest_yaml: &str) -> PyResult<String> {
    let manifest = parse_template_manifest(manifest_yaml)
        .map_err(|error| PyValueError::new_err(error.to_string()))?;
    serde_json::to_string(&manifest).map_err(|error| {
        PyValueError::new_err(format!("failed to encode template manifest: {error}"))
    })
}

/// Resolve supplied values against a template manifest, filling defaults.
#[pyfunction]
fn resolve_template_variables_json(manifest_yaml: &str, supplied_json: &str) -> PyResult<String> {
    let manifest = parse_template_manifest(manifest_yaml)
        .map_err(|error| PyValueError::new_err(error.to_string()))?;
    let supplied: BTreeMap<String, String> = serde_json::from_str(supplied_json)
        .map_err(|error| PyValueError::new_err(format!("invalid variables: {error}")))?;
    let resolved = resolve_variables(&manifest, &supplied)
        .map_err(|error| PyValueError::new_err(error.to_string()))?;
    serde_json::to_string(&resolved).map_err(|error| {
        PyValueError::new_err(format!("failed to encode resolved variables: {error}"))
    })
}

/// Render a serialized template repository snapshot into a Recipe snapshot.
#[pyfunction]
fn render_template_json(
    py: Python<'_>,
    snapshot_json: &str,
    variables_json: &str,
) -> PyResult<String> {
    let snapshot: RecipeFiles = serde_json::from_str(snapshot_json)
        .map_err(|error| PyValueError::new_err(format!("invalid template snapshot: {error}")))?;
    let variables: BTreeMap<String, VariableValue> = serde_json::from_str(variables_json)
        .map_err(|error| PyValueError::new_err(format!("invalid variables: {error}")))?;
    let rendered = py
        .detach(move || render_template(&snapshot, &variables))
        .map_err(|error| PyValueError::new_err(error.to_string()))?;
    serde_json::to_string(&rendered).map_err(|error| {
        PyValueError::new_err(format!("failed to encode rendered recipe: {error}"))
    })
}

/// Make a rendered snapshot answer to `slug`, whatever the template did.
#[pyfunction]
#[pyo3(signature = (snapshot_json, slug, name=None))]
fn ensure_identity_json(snapshot_json: &str, slug: &str, name: Option<&str>) -> PyResult<String> {
    let snapshot: RecipeFiles = serde_json::from_str(snapshot_json)
        .map_err(|error| PyValueError::new_err(format!("invalid recipe snapshot: {error}")))?;
    let out = ensure_identity(&snapshot, slug, name)
        .map_err(|error| PyValueError::new_err(error.to_string()))?;
    serde_json::to_string(&out)
        .map_err(|error| PyValueError::new_err(format!("failed to encode recipe: {error}")))
}

/// Adopt a serialized plain Recipe snapshot under `name`.
#[pyfunction]
#[pyo3(signature = (snapshot_json, name, description=None, repositories=None))]
fn adopt_recipe_json(
    py: Python<'_>,
    snapshot_json: &str,
    name: &str,
    description: Option<String>,
    repositories: Option<Vec<String>>,
) -> PyResult<String> {
    let snapshot: RecipeFiles = serde_json::from_str(snapshot_json)
        .map_err(|error| PyValueError::new_err(format!("invalid recipe snapshot: {error}")))?;
    let options = AdoptOptions {
        description,
        recipe_path: None,
        repositories,
    };
    let name = name.to_string();
    let adopted = py
        .detach(move || adopt_recipe(&snapshot, &name, &options))
        .map_err(|error| PyValueError::new_err(error.to_string()))?;
    serde_json::to_string(&adopted)
        .map_err(|error| PyValueError::new_err(format!("failed to encode recipe: {error}")))
}

/// Strictly parse serialized judge YAML sources into normalized definitions.
#[pyfunction]
fn parse_judge_definitions_json(py: Python<'_>, sources_json: &str) -> PyResult<String> {
    let sources: Vec<JudgeSource> = serde_json::from_str(sources_json)
        .map_err(|error| PyValueError::new_err(format!("invalid judge sources: {error}")))?;
    let parsed = py
        .detach(move || parse_judge_definitions(&sources))
        .map_err(|error| PyValueError::new_err(error.to_string()))?;
    serde_json::to_string(&parsed)
        .map_err(|error| PyValueError::new_err(format!("failed to encode parsed judges: {error}")))
}

/// Strictly parse the `type: mission` judges among serialized judge YAML sources.
#[pyfunction]
fn parse_mission_judge_definitions_json(py: Python<'_>, sources_json: &str) -> PyResult<String> {
    let sources: Vec<JudgeSource> = serde_json::from_str(sources_json)
        .map_err(|error| PyValueError::new_err(format!("invalid judge sources: {error}")))?;
    let parsed = py
        .detach(move || parse_mission_judge_definitions(&sources))
        .map_err(|error| PyValueError::new_err(error.to_string()))?;
    serde_json::to_string(&parsed).map_err(|error| {
        PyValueError::new_err(format!("failed to encode parsed mission judges: {error}"))
    })
}

#[pyfunction]
fn judge_definition_schema_json() -> String {
    judge_definition_json_schema()
}

#[pymodule]
fn _native(module: &Bound<'_, PyModule>) -> PyResult<()> {
    module.add("__version__", env!("CARGO_PKG_VERSION"))?;
    module.add_function(wrap_pyfunction!(check_recipe_files_json, module)?)?;
    module.add_function(wrap_pyfunction!(list_recipe_suggestions_json, module)?)?;
    module.add_function(wrap_pyfunction!(parse_template_manifest_json, module)?)?;
    module.add_function(wrap_pyfunction!(resolve_template_variables_json, module)?)?;
    module.add_function(wrap_pyfunction!(render_template_json, module)?)?;
    module.add_function(wrap_pyfunction!(ensure_identity_json, module)?)?;
    module.add_function(wrap_pyfunction!(adopt_recipe_json, module)?)?;
    module.add_function(wrap_pyfunction!(parse_judge_definitions_json, module)?)?;
    module.add_function(wrap_pyfunction!(
        parse_mission_judge_definitions_json,
        module
    )?)?;
    module.add_function(wrap_pyfunction!(judge_definition_schema_json, module)?)?;
    Ok(())
}
