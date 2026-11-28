use std::env;
use std::fs::{self, File};
use std::path::PathBuf;

fn main() {
    let src = "../../server-agent/openapi/spec.json";
    println!("cargo:rerun-if-changed={src}");

    let file = File::open(src).expect(
        "server-agent/openapi/spec.json missing — run `pnpm --filter @blossom/app agent:spec`",
    );
    let mut spec: serde_json::Value =
        serde_json::from_reader(file).expect("failed to parse openapi/spec.json");
    // The control plane writes the spec in OAS 3.1 style: nullable fields are
    // `anyOf: [T, {type: "null"}]`. progenitor 0.14 parses schemas as OAS 3.0,
    // where nullability is the `nullable: true` keyword and `{type: "null"}`
    // is unsupported (it panics with "invalid type: null"). Normalize in-memory
    // before codegen; the checked-in spec is untouched.
    normalize_nullable(&mut spec);

    let spec: openapiv3::OpenAPI = serde_json::from_value(spec).expect("failed to decode OpenAPI");
    let mut generator = progenitor::Generator::default();
    let tokens = generator
        .generate_tokens(&spec)
        .expect("progenitor codegen failed");
    let ast = syn::parse2(tokens).expect("failed to parse generated tokens");
    let content = prettyplease::unparse(&ast);

    let mut out_file =
        PathBuf::from(env::var("OUT_DIR").expect("Cargo sets OUT_DIR for build scripts"));
    out_file.push("codegen.rs");
    fs::write(out_file, content).expect("failed to write codegen.rs");
}

/// Rewrites OAS 3.1-style `anyOf: [T, {type: "null"}]` into an OAS 3.0
/// `nullable: true` schema so progenitor can generate `Option<T>`.
fn normalize_nullable(schema: &mut serde_json::Value) {
    if let serde_json::Value::Object(object) = schema {
        for value in object.values_mut() {
            normalize_nullable(value);
        }
        let Some(items) = object.get("anyOf").and_then(|v| v.as_array()).cloned() else {
            return;
        };
        let mut non_null = Vec::new();
        let mut saw_null = false;
        for item in items {
            if item.get("type").and_then(serde_json::Value::as_str) == Some("null") {
                saw_null = true;
            } else {
                non_null.push(item);
            }
        }
        if saw_null && non_null.len() == 1 {
            object.insert("nullable".into(), serde_json::Value::Bool(true));
            if let Some(item) = non_null.pop() {
                object.insert("anyOf".into(), serde_json::Value::Array(vec![item]));
            }
        }
    }
}
