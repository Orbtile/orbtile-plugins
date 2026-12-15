import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pluginDir = path.resolve(__dirname, "..", "com.orbtile.streamdeck.sdPlugin");
const profilesDir = path.join(pluginDir, "profiles");
mkdirSync(profilesDir, { recursive: true });

// Elgato's Qt/StreamDeck page folder Base32 alphabet (32 chars, skips 'V', ends with 'Z').
const ELGATO_B32_ALPHA = "0123456789ABCDEFGHIJKLMNOPQRSTUW";

function deterministicUuid(seed) {
  const bytes = Buffer.from(createHash("sha256").update(seed).digest().subarray(0, 16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function elgatoBase32PageDir(uuidStr) {
  const bytes = Buffer.from(uuidStr.replace(/-/g, ""), "hex");
  let bits = 0;
  let val = 0;
  let out = "";
  for (const b of bytes) {
    val = (val << 8) | b;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += ELGATO_B32_ALPHA[(val >> bits) & 31];
    }
  }
  if (bits > 0) {
    out += ELGATO_B32_ALPHA[(val << (5 - bits)) & 31];
  }
  return `${out}Z`;
}

const PROFILE_SPECS = [
  { fileName: "Orbtile-MK2-15", displayName: "Orbtile", model: "20GAA9902", cols: 5, rows: 3 },
  { fileName: "Orbtile-Mini-6", displayName: "Orbtile", model: "20GAI9901", cols: 3, rows: 2 },
  { fileName: "Orbtile-XL-32", displayName: "Orbtile", model: "20GAT9902", cols: 8, rows: 4 },
  { fileName: "Orbtile-Plus-8", displayName: "Orbtile", model: "20GBD9901", cols: 4, rows: 2 },
  { fileName: "Orbtile-Neo-8", displayName: "Orbtile", model: "20GBJ9901", cols: 4, rows: 2 },
  { fileName: "Orbtile-PlusXL-36", displayName: "Orbtile", model: "20GBX9901", cols: 9, rows: 4 },
];

for (const spec of PROFILE_SPECS) {
  const rootUuid = deterministicUuid(`orbtile.profile.root.${spec.fileName}`).toUpperCase();
  const pageUuid = deterministicUuid(`orbtile.profile.page0.${spec.fileName}`);
  const pageDirName = elgatoBase32PageDir(pageUuid);

  const tmpRoot = path.join(tmpdir(), `orbtile-prof-${spec.fileName}`);
  rmSync(tmpRoot, { recursive: true, force: true });
  const sdProfileDir = path.join(tmpRoot, `${rootUuid}.sdProfile`);
  const pageDir = path.join(sdProfileDir, "Profiles", pageDirName);
  mkdirSync(path.join(sdProfileDir, "Images"), { recursive: true });
  mkdirSync(path.join(pageDir, "Images"), { recursive: true });

  const topManifest = {
    Device: { Model: spec.model, UUID: "" },
    Name: spec.displayName,
    Pages: {
      Current: pageUuid,
      Default: pageUuid,
      Pages: [pageUuid],
    },
    Version: "2.0",
  };
  writeFileSync(path.join(sdProfileDir, "manifest.json"), JSON.stringify(topManifest), "utf8");

  const actions = {};
  for (let row = 0; row < spec.rows; row++) {
    for (let col = 0; col < spec.cols; col++) {
      const isHub = row === spec.rows - 1 && col === spec.cols - 1;
      const coordKey = `${col},${row}`;
      const actionId = deterministicUuid(`orbtile.action.${spec.fileName}.${coordKey}`);
      actions[coordKey] = {
        ActionID: actionId,
        LinkedTitle: false,
        Name: isHub ? "Orbtile Hub & Pager" : "Session Slot",
        Settings: isHub ? {} : { assignmentMode: "auto" },
        State: 0,
        States: [
          {
            ShowTitle: false,
          },
        ],
        UUID: isHub ? "com.orbtile.streamdeck.hub" : "com.orbtile.streamdeck.session",
      };
    }
  }

  const pageManifest = {
    Controllers: [
      {
        Actions: actions,
        Type: "Keypad",
      },
    ],
  };
  writeFileSync(path.join(pageDir, "manifest.json"), JSON.stringify(pageManifest), "utf8");

  const outZip = path.join(profilesDir, `${spec.fileName}.streamDeckProfile`);
  rmSync(outZip, { force: true });
  execFileSync("zip", ["-rq", outZip, `${rootUuid}.sdProfile`], { cwd: tmpRoot });
  rmSync(tmpRoot, { recursive: true, force: true });
}

console.log(`Generated ${PROFILE_SPECS.length} .streamDeckProfile archives.`);
