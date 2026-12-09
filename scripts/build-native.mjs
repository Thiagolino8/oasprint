import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, copyFile, mkdir, readFile, rm, symlink } from "node:fs/promises";
import { resolve } from "node:path";
import { parseArgs } from "node:util";

const targets = {
  "linux-x64": "x86_64-unknown-linux-musl",
  "linux-arm64": "aarch64-unknown-linux-musl",
  "darwin-x64": "x86_64-apple-darwin",
  "darwin-arm64": "aarch64-apple-darwin",
  "win32-x64": "x86_64-pc-windows-msvc",
};
const { values } = parseArgs({
  options: { target: { type: "string" }, test: { type: "boolean", default: false } },
});
const platform = values.target
  ? Object.keys(targets).find((key) => targets[key] === values.target)
  : `${process.platform}-${process.arch}`;
const target = targets[platform];
if (!target) throw new Error(`Plataforma sem build nativo: ${values.target ?? platform}`);
const cargo = (args, env = process.env) =>
  execFileSync(
    "cargo",
    [
      "+1.99.1",
      ...args,
      ...overrides,
      "--manifest-path",
      "native/Cargo.toml",
      "--locked",
      "--target",
      target,
    ],
    { env, stdio: "inherit" },
  );

// FORGE_BACKEND aponta para o rustc_codegen_forge compatível com o Rust 1.99.1.
const backend = process.env.FORGE_BACKEND;
const targetDir = backend ? ".cache/forge-target" : ".cache/native-target";
const env = { ...process.env };
const overrides = [];
const report = resolve(`.cache/forge-${values.test ? "test" : "build"}-${target}.tsv`);
if (backend) {
  await mkdir(".cache", { recursive: true });
  await rm(report, { force: true });
  // O build parte de um diretório novo para que todo crate passe pelo backend.
  if (!values.test) await rm(targetDir, { recursive: true, force: true });
  Object.assign(env, {
    RUSTC_BOOTSTRAP: "1",
    CARGO_ENCODED_RUSTFLAGS: `-Zcodegen-backend=${resolve(backend)}`,
    FORGE_TIMINGS_LOG: report,
  });
  if (target.endsWith("-windows-msvc")) {
    env.FORGE_EXPERIMENTAL_WINDOWS = "1";
    // Forge v0.1.10 recusa o unwind MSVC destes crates com MIR e backend em nível 2
    // ("cleanup code continues in the function's normal code"). O nível 1 continua no Forge.
    for (const name of ["icu_normalizer", "idna"])
      overrides.push("--config", `profile.release.package.${name}.opt-level=1`);
    // Com LTO, o executável COFF referencia __imp_ de estáticos de outros crates sem defini-los.
    overrides.push("--config", "profile.release.lto=false");
  }
}
const phases = async () =>
  new Set(
    (await readFile(report, "utf8"))
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => line.split("\t").slice(0, 3).join(" ")),
  );

if (values.test) {
  cargo(["test", "--release", "--target-dir", targetDir], env);
  if (backend) {
    assert.ok(
      (await phases()).has("phase oasprint backend"),
      "Testes Rust sem fase backend no Forge",
    );
    console.log(`Forge: testes Rust compilados e executados em ${target}`);
  }
} else {
  cargo(["build", "--release", "--target-dir", targetDir], env);
  if (backend) {
    // Todo crate das dependências normais do executável, no alvo e com as features resolvidas,
    // precisa da fase backend. `cargo tree` omite proc-macros e build scripts, que rodam no host
    // com LLVM, e opcionais inativos que `cargo metadata` ainda lista.
    const expected = new Set([
      "oasprint",
      ...execFileSync(
        "cargo",
        [
          "+1.99.1",
          "tree",
          "--manifest-path",
          "native/Cargo.toml",
          "--locked",
          "--target",
          target,
          "--edges",
          "normal,no-proc-macro",
          "--prefix",
          "none",
          "--no-dedupe",
          "--format",
          "{lib}",
        ],
        { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
      )
        .split(/\r?\n/)
        .filter(Boolean),
    ]);
    const recorded = await phases();
    const missing = [...expected].filter((name) => !recorded.has(`phase ${name} backend`));
    assert.deepEqual(missing, [], `Crates sem fase backend no Forge: ${missing.join(", ")}`);
    assert.ok(recorded.has("phase oasprint link"), "Executável sem fase link no Forge");
    console.log(
      `Forge: ${expected.size} crates do cargo tree (${target}) com fase backend: ${[...expected].sort().join(", ")}`,
    );
  }
  const executable = platform.startsWith("win32-") ? "oasprint.exe" : "oasprint";
  const directory = `npm/${platform}/bin`;
  await mkdir(directory, { recursive: true });
  await copyFile(`${targetDir}/${target}/release/${executable}`, `${directory}/${executable}`);
  await chmod(`${directory}/${executable}`, 0o755);
  await copyFile("LICENSE", `npm/${platform}/LICENSE`);
  // Unpublished native packages still need to resolve during development and CI.
  try {
    await symlink(resolve(`npm/${platform}`), `node_modules/oasprint-${platform}`, "junction");
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
  }
}
