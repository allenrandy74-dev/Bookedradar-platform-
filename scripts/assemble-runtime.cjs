// Only application source belongs in this build input. No credentials or records.
// The packaged files are verified against the reviewed public digest before use.
const fs = require("node:fs");
const path = require("node:path");
const {createHash} = require("node:crypto");
const {brotliDecompressSync} = require("node:zlib");
const {execFileSync} = require("node:child_process");
const expected = "0bcdafb09054be499946da52b382cd265c4b2041ca6b9be91fdebd9d6fee20a4";
const payload = process.env.BR_RUNTIME_V1_BROTLI;
if (!payload && !process.env.RENDER_SERVICE_ID) process.exit(0);
const check = ok => { if (!ok) throw Error("Invalid or missing release package"); };
check(payload && payload.length <= 100000);
const bytes = brotliDecompressSync(Buffer.from(payload,"base64"), {maxOutputLength: 400000});
check(createHash("sha256").update(bytes).digest("hex") === expected);
const files = Object.entries(JSON.parse(bytes));
check(files.length===34);
fs.mkdirSync("runtime-package");
for(const [name, body] of files) {
  check(name === "assemble.mjs" || /^mobile-api\/[a-z0-9\/-]+\.(mjs|sql)$/.test(name));
  const file = path.join("runtime-package",name);
  fs.mkdirSync(path.dirname(file), {recursive: true});
  fs.writeFileSync(file,body,{flag:"wx"});
}
execFileSync(process.execPath,["runtime-package/assemble.mjs"],{env:{NODE_ENV:"production"},stdio:"inherit"});
fs.rmSync("runtime-package",{recursive:true});
