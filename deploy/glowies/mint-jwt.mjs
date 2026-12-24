import { createPrivateKey, createPublicKey, sign } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";

const keyPath = process.env.SQLD_JWT_PRIVATE_KEY_PATH;
const outPath = process.argv[2];

if (!keyPath || !outPath) {
  console.error("usage: SQLD_JWT_PRIVATE_KEY_PATH=jwt.key node deploy/glowies/mint-jwt.mjs <out-file>");
  console.error("Writes the client JWT and the SQLD_AUTH_JWT_KEY public key next to it. Prints paths only.");
  process.exit(2);
}

const privateKey = createPrivateKey(readFileSync(keyPath));
const now = Math.floor(Date.now() / 1000);
const header = base64url(JSON.stringify({ alg: "EdDSA", typ: "JWT" }));
const payload = base64url(JSON.stringify({ iat: now, exp: now + 60 * 60 * 24 * 365 }));
const signingInput = `${header}.${payload}`;
const signature = sign(null, Buffer.from(signingInput), privateKey).toString("base64url");
const token = `${signingInput}.${signature}`;

const jwk = createPublicKey(privateKey).export({ format: "jwk" });
if (jwk.kty !== "OKP" || jwk.crv !== "Ed25519" || typeof jwk.x !== "string") {
  console.error("SQLD_JWT_PRIVATE_KEY_PATH is not an Ed25519 private key");
  process.exit(1);
}

writeFileSync(outPath, `${token}\n`, { mode: 0o600 });
writeFileSync(`${outPath}.pub`, `${jwk.x}\n`, { mode: 0o600 });
console.log(`wrote client jwt to ${outPath}`);
console.log(`wrote SQLD_AUTH_JWT_KEY to ${outPath}.pub`);

function base64url(value) {
  return Buffer.from(value).toString("base64url");
}
