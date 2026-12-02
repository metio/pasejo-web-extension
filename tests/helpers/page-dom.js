// SPDX-FileCopyrightText: The pasejo Authors
// SPDX-License-Identifier: 0BSD

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

// Puts the body of one of the extension's pages into `document`, without
// its script tags, so a test loads the page's script against the markup
// the extension ships.
export function loadPageBody(document, relPath) {
  const html = fs.readFileSync(path.join(root, relPath), "utf8");
  const body = html.slice(html.indexOf("<body>") + 6, html.indexOf("</body>"));
  document.body.innerHTML = body.replace(/<script[^>]*><\/script>/g, "");
}
