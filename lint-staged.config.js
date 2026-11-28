/**
 * @filename: lint-staged.config.js
 * @type {import('lint-staged').Configuration}
 */
export default {
  "{app,packages}/**/*.{js,jsx,ts,tsx,json,css,md}": "oxfmt",
  "{app,packages}/**/*.{js,jsx,ts,tsx}": "oxlint --fix --deny-warnings",
  // Rust (workspace under crates/). Run once on the whole workspace rather than
  // per-file: cargo fmt/clippy operate on the workspace, not individual paths.
  // lint-staged re-stages the matched .rs files after fmt rewrites them.
  "crates/**/*.rs": () => [
    "cargo fmt --manifest-path Cargo.toml --all",
    "cargo clippy --manifest-path Cargo.toml --all-targets --all-features --fix --allow-dirty --allow-staged -- -D warnings",
  ],
};
