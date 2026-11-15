import { expect, it } from "vitest";
import { Schema } from "effect";
import { CorpusConfig, sections, windowText } from "../src/domain";
import { publicUrl } from "../src/fetch";
import { where } from "../src/corpus";
it("rejects traversal and untrusted upstream destinations", () => {
  for (const name of ["../tls", "/tls", "tls?x=1", "_registry"])
    expect(() => Schema.decodeUnknownSync(CorpusConfig)({ name })).toThrow();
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
  expect(sections("1. Intro .... 2\n1. Intro\nbody\n2. End")).toEqual([
    { section: "1", title: "Intro", line: 2 },
    { section: "2", title: "End", line: 4 },
  ]);
});
