// Provenance check for the two dependency bumps deps-automerge.yml merges without review:
// camouflage-tui and @hotcell/sdk. Each resolved version in package-lock.json must carry an
// npm registry attestation with SLSA provenance (predicate https://slsa.dev/provenance/v1) whose
// subject digest is the tarball's sha512 and whose build workflow is the release workflow of
// directionally-local/camouflage or directionally-local/hotcell on refs/heads/main.
//
// Usage: node scripts/check-deps-provenance.mjs
//        LOCKFILE=<path to the PR's package-lock.json> node scripts/check-deps-provenance.mjs
// Exit 0 when both packages verify, 1 otherwise.
import { readFile } from "node:fs/promises";

const EXPECTED = {
  "camouflage-tui": {
    repository: "https://github.com/directionally-local/camouflage",
    path: ".github/workflows/release-please.yml",
    ref: "refs/heads/main",
    workflowUri: "https://github.com/directionally-local/camouflage/.github/workflows/release-please.yml@refs/heads/main",
  },
  "@hotcell/sdk": {
    repository: "https://github.com/directionally-local/hotcell",
    path: ".github/workflows/release.yml",
    ref: "refs/heads/main",
    workflowUri: "https://github.com/directionally-local/hotcell/.github/workflows/release.yml@refs/heads/main",
  },
};

const PREDICATE_TYPE = "https://slsa.dev/provenance/v1";
const lockPath = process.env.LOCKFILE || new URL("../package-lock.json", import.meta.url);
const lock = JSON.parse(await readFile(lockPath, "utf8"));
const packages = lock.packages ?? {};

let ok = true;
for (const [name, expected] of Object.entries(EXPECTED)) {
  const entry = packages[`node_modules/${name}`];
  const version = entry?.version;
  const integrity = entry?.integrity;
  if (!version || !integrity?.startsWith("sha512-")) {
    console.error(`${name}: not found in package-lock.json with a sha512 integrity`);
    ok = false;
    continue;
  }
  const expectedSha512Hex = Buffer.from(integrity.slice("sha512-".length), "base64").toString("hex");
  // npm publishes the purl subject for scoped packages with an encoded scope (@hotcell/sdk ->
  // %40hotcell/sdk) while unscoped ones keep the plain name.
  const purlName = name.startsWith("@") ? name.replace("@", "%40") : name;
  const metaUrl = `https://registry.npmjs.org/${name.startsWith("@") ? name.replace("/", "%2F") : name}/${version}`;
  try {
    const metaRes = await fetch(metaUrl);
    if (!metaRes.ok) throw new Error(`registry returned ${metaRes.status} for ${metaUrl}`);
    const meta = await metaRes.json();
    const att = meta.dist?.attestations;
    if (att?.provenance?.predicateType !== PREDICATE_TYPE || typeof att.url !== "string") {
      throw new Error(`${name}@${version} has no SLSA provenance attestation`);
    }
    const attRes = await fetch(att.url);
    if (!attRes.ok) throw new Error(`attestations returned ${attRes.status} for ${name}@${version}`);
    const json = await attRes.json();
    const provenance = (json.attestations ?? []).find((a) => a?.predicateType === PREDICATE_TYPE);
    const payload = provenance?.bundle?.dsseEnvelope?.payload;
    if (!payload) throw new Error(`${name}@${version} has no provenance bundle`);
    const statement = JSON.parse(Buffer.from(payload, "base64").toString("utf8"));
    const subject = (statement.subject ?? []).find(
      (s) =>
        typeof s?.name === "string" &&
        (s.name === `pkg:npm/${purlName}@${version}` ||
          s.name === `pkg:npm/${purlName.replace("/", "%2F")}@${version}` ||
          s.name === `pkg:npm/${name}@${version}`) &&
        (s.digest?.sha512 === expectedSha512Hex || s.digest?.sha512 === integrity.slice("sha512-".length)),
    );
    if (!subject) throw new Error(`${name}@${version} provenance subject/digest does not match the locked tarball`);
    const workflow = statement.predicate?.buildDefinition?.externalParameters?.workflow;
    if (
      !workflow ||
      workflow.repository !== expected.repository ||
      workflow.path !== expected.path ||
      workflow.ref !== expected.ref
    ) {
      throw new Error(`${name}@${version} provenance workflow is not ${expected.repository} ${expected.path}@${expected.ref}: ${JSON.stringify(workflow)}`);
    }
    console.log(`${name}@${version}: provenance ok (${expected.workflowUri}, sha512 matches package-lock.json)`);
  } catch (error) {
    console.error(`${name}@${version}: provenance check failed: ${error instanceof Error ? error.message : String(error)}`);
    ok = false;
  }
}
process.exit(ok ? 0 : 1);
