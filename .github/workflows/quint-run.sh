# Sourced by specs.yml: `quint_run <quint run arguments>` prints quint run's output, never failing
# the step itself (a violation can be the expected outcome). If the Rust evaluator still cannot be
# had, the run is repeated on the TypeScript backend, saying so, rather than failing the job.
quint_run() {
  local out
  out="$(quint run "$@" </dev/null 2>&1)" || true
  if grep -q 'QNT516' <<<"$out"; then
    echo "::warning::The Rust evaluator could not be fetched; quint run fell back to the TypeScript backend."
    out="$(quint run --backend=typescript "$@" </dev/null 2>&1)" || true
  fi
  printf '%s\n' "$out"
}
