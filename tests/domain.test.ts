import { expect, it } from "vitest";
import { CorpusConfig, publicError, sections, windowText } from "../src/domain";
import { publicUrl } from "../src/fetch";
import { where } from "../src/corpus";
import { cleanMailBody, stripHtml } from "../src/mail";
it("rejects traversal and untrusted upstream destinations", () => {
  for (const name of ["../tls", "/tls", "tls?x=1", "_registry"])
    expect(() => CorpusConfig.parse({ name })).toThrow();
  for (const url of [
    "http://datatracker.ietf.org/",
    "https://datatracker.ietf.org.attacker.test/",
    "https://u:p@datatracker.ietf.org/",
    "https://127.0.0.1/",
  ])
    expect(() => publicUrl(url)).toThrow();
});
it("keeps user SQL fragments in parameters", () => {
  const value = "' OR 1=1 --";
  const result = where({ contains: value });
  expect(result.sql).not.toContain(value);
  expect(result.bindings).toContain(value);
});
it("marks bounded reads and ignores table-of-contents entries", () => {
  expect(windowText("one\ntwo\nthree", 2, 1)).toMatchObject({
    text: "two",
    partial: true,
    totalLines: 3,
  });
  expect(
    sections(
      "1. Intro .... 2\n2. Body    14\n1. Intro\nbody\n2. Changes from RFC 9110\nAppendix A.  Examples\nA.1.  First Example\nA.1.2.  Nested Detail\nAppendix B.1.  Notes\nA. Not a subsection",
    ),
  ).toEqual([
    { section: "1", title: "Intro", line: 3 },
    { section: "2", title: "Changes from RFC 9110", line: 5 },
    { section: "Appendix A", title: "Examples", line: 6 },
    { section: "A.1", title: "First Example", line: 7 },
    { section: "A.1.2", title: "Nested Detail", line: 8 },
    { section: "Appendix B.1", title: "Notes", line: 9 },
  ]);
});
it("strips mail list footers and short signatures while keeping inline replies below signatures", () => {
  const withFooter =
    "Agreed.\n-- \nAlice\nhttps://example.org\n_______________________________________________\nhttpbis mailing list\nhttps://mailarchive.ietf.org\n";
  expect(cleanMailBody(withFooter)).toBe("Agreed.");
  const withInlineReply =
    "See below.\n-- \nAlice\n> Quoted point\nMy inline reply below the signature.\n";
  expect(cleanMailBody(withInlineReply)).toContain(
    "My inline reply below the signature.",
  );
});
it("strips HTML blocks with newlines (including bodyless fragments) and redacts internal errors", () => {
  expect(stripHtml("<p>First</p><p>Second</p><script>bad()</script>")).toBe(
    "First\nSecond",
  );
  expect(publicError(new Error("SQLITE_CORRUPT: boom"), false)).toBe(
    "Operation failed",
  );
  expect(publicError(new Error("SQLITE_CORRUPT: boom"), true)).toContain(
    "SQLITE_CORRUPT",
  );
});
