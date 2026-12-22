/**
 * html_to_markdown takes each tag for what it is: <b>, <i>, <a>, <p> and <li>
 * used to match any tag that starts with those letters (<body>, <br>, <img>,
 * <area>, <path>, <link>...), which moved the ** and * and gave links the
 * wrong address. Found on 2026-12-22 testing toolsnap@0.1.0 on Windows.
 *
 * Run: npx tsx test/html-to-markdown.ts
 */
import { callTool } from "../src/tools/index.js";
import type { Env } from "../src/index.js";

const CASES: [label: string, html: string, markdown: string][] = [
  ["<body> is not <b>", "<body><p>Hola <strong>W</strong>.</p></body>", "Hola **W**."],
  ["<br> is not <b>", "<p>a<br>c <b>W</b></p>", "a\nc **W**"],
  ["<button> is not <b>", "<p>a <button>b</button> <b>c</b></p>", "a b **c**"],
  ["a custom element is not <b>", "<p>x <b-icon></b-icon><b>y</b></p>", "x **y**"],
  ["<img> is not <i>", '<p><img src="x.png"> y <i>z</i></p>', "y *z*"],
  ["<input>, <ins> and <embed> are not <i> or <em>", '<p><embed src="x"><input name="q"><ins>n</ins> <em>k</em></p>', "n *k*"],
  ["<area> is not <a>", '<map><area href="/m"></map><p>q <a href="/x">dos</a></p>', "q [dos](/x)"],
  ["<area> is not <a>, single quotes", "<map><area href='/m'></map><p>q <a href='/x'>dos</a></p>", "q [dos](/x)"],
  ["<picture> is not <p>", "<picture>uno</picture> dos<p>tres</p>", "uno dos\ntres"],
  ["<link> is not <li>", '<ul><link rel="x">\n<li>a</li><li>b</li></ul>', "- a\n- b"],
  // The real tags, with attributes, in capitals or split over two lines.
  ["the real tags still match", '<p class="k">x <b class="k">y</b> <B>Z</B> <strong\nid="a">w</strong> <i\tid="b">v</i> <EM>u</EM></p>', "x **y** **Z** **w** *v* *u*"],
  ["links and lists still match", '<ol><li class="k">uno</li><li>dos</li></ol><a class="k" href="/x">tres</a>', "1. uno\n2. dos\n\n[tres](/x)"],
];

let failures = 0;
for (const [label, html, expected] of CASES) {
  const got = await callTool("html_to_markdown", { html }, {} as Env);
  if (got === expected) console.log(`ok: ${label}`);
  else {
    failures++;
    console.error(`FAIL: ${label}\n  expected ${JSON.stringify(expected)}\n  got      ${JSON.stringify(got)}`);
  }
}
if (failures) {
  console.error(`${failures} failure(s)`);
  process.exit(1);
}
