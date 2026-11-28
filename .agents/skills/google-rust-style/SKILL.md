---
name: google-rust-style
description: Enforce Google Rust Style Guide conventions (https://google.github.io/styleguide/rustguide.html) across Blossom Rust crates under crates/. Use when creating or splitting Rust crates, organizing modules, writing or reviewing Rust code, refactoring imports/visibility/error handling, or checking workspace layout.
---

# Google Rust Style Guide (Blossom Adaptation)

Source: `https://google.github.io/styleguide/rustguide.html` (paired with repository-specific invariants in `docs/development/rust.md`).

## 1. Crate Boundaries & Flat File Layout

- **Crate-first decomposition:** Prefer focused, acyclic library crates over monolithic crates with deep module trees. Decide crate boundaries before introducing nested submodules.
- **Flat `src/` layout:** Keep each crate's `src/` directory flat (single directory of `.rs` files alongside `lib.rs` or `main.rs`). Do not create multi-level subdirectories like `src/a/b/c.rs`; needing subdirectories is a signal that the crate should be split.
- **Leaf module naming:** Name a leaf module after its primary user-defined item (e.g., `CertificateStore` in `certificate_store.rs` or `certificate.rs`).
- **Non-leaf `lib.rs` / `mod.rs`:** Contain only `mod` declarations, crate-level docs, and `pub use` re-exports so internal file layout stays an implementation detail behind the crate boundary.
- **Library vs. binary distinction:** Enforce API design, typed errors, and encapsulation strictly on library crates (`crates/blossom-*`); prioritize straightforward wiring and `anyhow::Result` in the binary composition root (`crates/server-agent`).

## 2. Imports (`use`) and Qualification

- **No glob imports:** Never use `use foo::*;` in production code. The only permitted exceptions are `use super::*;` inside `#[cfg(test)] mod tests` and `use Enum::*;` scoped locally inside a function or `match` block for a single enum.
- **No custom preludes:** Do not define or re-export `prelude` modules.
- **Module-level granularity (`imports_granularity = "Module"`):** Import items from at most one module per `use` statement; never nest `::` inside braces:
  - Good: `use std::fs::{File, OpenOptions};`
  - Avoid: `use std::{fs::File, io::Read};`
- **Import ordering:** Group imports in standard order separated by blank lines: `std`, external/workspace crates, `crate`/`super`/`self`. Let `cargo fmt` sort within groups.
- **Locally-scoped trait imports:** Import traits inside the function/impl block where their methods are called (`use std::io::Write as _;`) unless used pervasively across the whole file. Use `as _` when only trait methods are needed.
- **Function vs. type qualification:** Qualify free functions with their parent module (`fs::read`, `mem::replace`, `time::sleep`) unless standard/ubiquitous, and use types and traits unqualified (`PathBuf`, `HashMap`, `Display`).

## 3. Visibility & Encapsulation

- Use the narrowest visibility that serves real callers: private by default, then `pub(crate)` for cross-module helpers within a crate, then `pub` re-exported at the crate root only for intentional public APIs.
- Keep `#[cfg(test)]` helpers private to test modules.

## 4. Ownership, Borrowing & API Design

- **Prefer unique ownership and borrowing:** Avoid `Arc` or `Rc` by default; prefer direct values, `Box`, and `&` / `&mut` borrows unless shared ownership across tasks/threads is genuinely required.
- **Flexible borrowed parameters:** Accept `&str`, `&[T]`, `&Path`, and `Option<&T>` instead of `&String`, `&Vec<T>`, `&PathBuf`, or `&Option<T>`. Take owned values (`String`, `PathBuf`, `Vec<u8>`) when storing in structs, spawning tasks, or sending over channels.
- **Traits for polymorphism & ports:** Use traits for abstraction boundaries (`impl Trait`, `dyn Port`) and extension traits — never merely as namespace containers for static functions.
- **No opaque booleans:** Replace non-obvious `bool` parameters with small domain enums (`TlsMode::Staging` vs `TlsMode::Production`), keeping clear binary config flags (`enabled: bool`) as `bool`.
- **Attributes:**
  - Mark pure constructors, builders, and guards `#[must_use]`.
  - Apply `#[non_exhaustive]` to externally evolving wire/API structs or enums; keep internal state-machine enums exhaustive so missing match arms fail to compile.

## 5. Error Handling & Panics

- **`Option` vs `Result`:** Use `Option` when absence is normal and requires no diagnostic cause; use `Result` for all fallible I/O, network, process, certificate, and protocol operations.
- **No check-then-unwrap:** Prove invariants with pattern matching (`let ... else`, `if let Some(v) = ...`) instead of `if x.is_some() { x.unwrap() }`.
- **No bare `.unwrap()` in production code:** Use `?` or `.expect("explicit invariant reason")` only for provably unreachable invariants. Inline `#[cfg(test)]` tests may use `.unwrap()` / `.expect(...)` with clear context.
- **No `catch_unwind`:** Do not use `std::panic::catch_unwind` for control flow or error recovery.
- **Typed errors in libraries:** Use `thiserror` (or explicit domain error enums) in library crates where callers match or report structured phases; reserve `anyhow::Result` for the binary crate, CLI entrypoints, and tests.

## 6. Formatting, Lints, Safety & Docs

- Format everything with `cargo fmt --all` (default `rustfmt` settings) and keep `cargo clippy --locked --all-targets --all-features -- -D warnings` clean.
- Prefer `#[expect(lint, reason = "...")]` over `#[allow(...)]`; never add crate-wide `#![allow(...)]` suppressions.
- Avoid `unsafe` whenever safe Rust suffices. Isolate required `unsafe` in a small safe wrapper with a `// SAFETY:` comment documenting every upheld invariant.
- Document public items with concise `///` doc comments (purpose, error/panic conditions); comment *why* in implementation code, not *what*.
