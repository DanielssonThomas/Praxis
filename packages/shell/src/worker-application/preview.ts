import { createHash } from "node:crypto";
import { lstat, open, realpath } from "node:fs/promises";
import { join } from "node:path";
import { gitDirectoryAnchor, rejectRedirects } from "../git-layout.js";

const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const maximumBytes = 2 * 1024 * 1024;
const leaseDirectory = /^worker-app\/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/** Read the declared browser report from the retained, physically anchored application directory. */
export async function readOwnedPreview(root: string, directory: string, anchor: string) {
  if (!leaseDirectory.test(directory)) return;
  const artifacts = join(root, directory);
  const path = join(artifacts, "reports", "praxis-workstation.png");
  try {
    await rejectRedirects(artifacts);
    if (await gitDirectoryAnchor(artifacts) !== anchor) return;
    await rejectRedirects(join(artifacts, "reports"));
    const entry = await lstat(path, { bigint: true });
    if (!entry.isFile() || entry.nlink !== 1n || entry.size < 33 || entry.size > maximumBytes ||
        await realpath(path) !== path) return;
    const file = await open(path, "r");
    try {
      const { dev, ino, size } = await file.stat({ bigint: true });
      if (dev !== entry.dev || ino !== entry.ino || size !== entry.size) return;
      const bytes = Buffer.alloc(Number(size));
      const { bytesRead } = await file.read(bytes);
      if (bytesRead !== bytes.length || !bytes.subarray(0, 8).equals(pngSignature) ||
          await gitDirectoryAnchor(artifacts) !== anchor) return;
      return { bytes, sha256: createHash("sha256").update(bytes).digest("hex") };
    } finally { await file.close(); }
  } catch { return undefined; }
}
