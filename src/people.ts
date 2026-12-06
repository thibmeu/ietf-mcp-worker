import type { Document } from "./domain";

/** An author string as stored on records: "Name <address>" for mail, a login for GitHub. */
export type Identity = { alias: string; count: number };
export type Link = { alias: string; personId: string };

const address = (alias: string) => /<([^<>\s]+@[^<>\s]+)>\s*$/.exec(alias)?.[1].toLowerCase();
const display = (alias: string) =>
  alias
    .replace(/<[^>]*>\s*$/, "")
    .replace(/\s+via\s+.*$/i, "")
    .replace(/["']/g, "")
    .trim();
export const normalName = (alias: string) =>
  display(alias)
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .split(/[\s,.]+/)
    .filter(Boolean)
    .sort()
    .join(" ");

export const mailAddress = address;

const BOT_EMAIL_RE =
  /^(?:internet-drafts|noreply|no-reply|iesg-secretary|session-request|agenda|datatracker|ietf-secretariat|mailman-owner)@ietf\.org$|^(?:rfc-editor|errata)@rfc-editor\.org$|^iana@iana\.org$|^(?:noreply|no-reply|notifications|dependabot|github-actions)@|-(?:bounces|request|owner)@/i;
const BOT_NAME_RE = /\[bot\]$|^internet-drafts@ietf\.org$|^ietf[- ]secretariat$/i;

/** Detect IETF/GitHub automated infrastructure accounts so real participants sort first. */
export function isAutomatedIdentity(
  name: string,
  emails: string[] = [],
  aliases: string[] = [],
): boolean {
  if (BOT_NAME_RE.test(name.trim())) return true;
  if (emails.some((e) => BOT_EMAIL_RE.test(e.trim()))) return true;
  if (aliases.some((a) => BOT_NAME_RE.test(a.trim()) || BOT_EMAIL_RE.test(address(a) ?? a.trim())))
    return true;
  return false;
}

const ROLE_SLUGS: Record<string, string> = {
  chair: "Chair",
  ad: "Area Director",
  secr: "Secretary",
  delegate: "WG Delegate",
  liaison: "Liaison",
  editor: "Editor",
  author: "Author",
  techadv: "Technical Advisor",
};

export function roleLabel(slugOrName: string): string {
  const key = slugOrName.trim().toLowerCase();
  return ROLE_SLUGS[key] ?? slugOrName.trim();
}

/** Extract canonical short role tags (Chair, Area Director, Secretary, Editor, Author) from free-form role text. */
export function roleTagsFromText(text: string): string[] {
  const tags = new Set<string>();
  if (/\bchair\b/i.test(text)) tags.add("Chair");
  if (/\barea director\b|\bAD\b/.test(text)) tags.add("Area Director");
  if (/\bsecretary\b/i.test(text)) tags.add("Secretary");
  if (/\beditor\b|\(ed\.\)/i.test(text)) tags.add("Editor");
  if (/\bauthor\b/i.test(text)) tags.add("Author");
  if (/\bdelegate\b/i.test(text)) tags.add("WG Delegate");
  if (/\bliaison\b/i.test(text)) tags.add("Liaison");
  return [...tags];
}

export type SeedPerson = {
  name: string;
  roles: string[];
  affiliation?: string;
  email?: string;
  documents?: string;
};

/** Parse Working Group leadership & Document authors/editors tables from seeded digests/people.md. */
export function parseSeedPeopleDigest(md: string): {
  leadership: { name: string; role: string; email?: string; affiliation?: string }[];
  people: SeedPerson[];
} {
  const leadership: { name: string; role: string; email?: string; affiliation?: string }[] = [];
  const byName = new Map<string, SeedPerson>();
  const add = (entry: {
    name: string;
    roles: string[];
    affiliation?: string;
    email?: string;
    documents?: string;
  }) => {
    const key = entry.name.toLowerCase();
    const cur = byName.get(key);
    if (cur) {
      cur.roles = [...new Set([...cur.roles, ...entry.roles])];
      if (!cur.affiliation && entry.affiliation) cur.affiliation = entry.affiliation;
      if (!cur.email && entry.email) cur.email = entry.email;
      if (!cur.documents && entry.documents) cur.documents = entry.documents;
    } else {
      byName.set(key, { ...entry, roles: [...new Set(entry.roles)] });
    }
  };
  let section = "";
  for (const raw of md.split(/\r?\n/)) {
    const h = /^##\s+(.+)/.exec(raw);
    if (h) {
      section = h[1].toLowerCase();
      continue;
    }
    if (!raw.startsWith("|") || /^\|[\s-|]+\|$/.test(raw)) continue;
    const cells = raw
      .slice(1, raw.endsWith("|") ? -1 : undefined)
      .split("|")
      .map((c) => c.trim());
    if (cells.length < 2 || /^(role|name)$/i.test(cells[0])) continue;
    if (section.includes("leadership") && cells.length >= 2) {
      const [role, name, affiliation = "", email = ""] = cells;
      if (!name || !role) continue;
      const cleanRole = roleLabel(role);
      leadership.push({
        name,
        role: cleanRole,
        ...(affiliation ? { affiliation } : {}),
        ...(email ? { email } : {}),
      });
      add({
        name,
        roles: [cleanRole],
        ...(affiliation ? { affiliation } : {}),
        ...(email ? { email } : {}),
      });
    } else if (section.includes("author") && cells.length >= 2) {
      const [name, documents = "", affiliation = "", email = ""] = cells;
      if (!name) continue;
      const roles = documents.includes("(ed.)") ? ["Editor", "Author"] : ["Author"];
      add({
        name,
        roles,
        ...(documents ? { documents } : {}),
        ...(affiliation ? { affiliation } : {}),
        ...(email ? { email } : {}),
      });
    }
  }
  return { leadership, people: [...byName.values()] };
}

/**
 * Consolidate author aliases into people: Datatracker person ids are exact links;
 * identical multi-word display names (DMARC rewrites, case, accents, word order)
 * are a weaker merge that only applies to mail aliases.
 */
export function consolidate(identities: Identity[], links: Link[]) {
  const parent = new Map<string, string>();
  const find = (x: string): string => {
    const p = parent.get(x) ?? x;
    if (p === x) return x;
    const root = find(p);
    parent.set(x, root);
    return root;
  };
  const union = (a: string, b: string) => {
    const ra = find(a),
      rb = find(b);
    if (ra !== rb) parent.set(ra, rb);
  };
  const known = new Set(identities.map((i) => i.alias));
  const byPerson = new Map<string, string>();
  const person = new Map<string, string>();
  for (const link of links) {
    if (!known.has(link.alias)) continue;
    person.set(link.alias, link.personId);
    const first = byPerson.get(link.personId);
    if (first) union(link.alias, first);
    else byPerson.set(link.personId, link.alias);
  }
  const byName = new Map<string, string>();
  for (const { alias } of identities) {
    if (!address(alias)) continue;
    const name = normalName(alias);
    if (name.split(" ").length < 2) continue;
    const first = byName.get(name);
    if (first) union(alias, first);
    else byName.set(name, alias);
  }
  const groups = new Map<string, Identity[]>();
  for (const identity of identities) {
    const root = find(identity.alias);
    let list = groups.get(root);
    if (!list) {
      list = [];
      groups.set(root, list);
    }
    list.push(identity);
  }
  return [...groups.values()].map((members) => {
    members.sort((a, b) => b.count - a.count || a.alias.localeCompare(b.alias));
    const ids = [...new Set(members.flatMap((m) => person.get(m.alias) ?? []))];
    const named = members.find((m) => address(m.alias) && display(m.alias));
    const name = named ? display(named.alias) : members[0].alias;
    return {
      name,
      personId: ids[0],
      aliases: members.map((m) => m.alias),
      emails: [...new Set(members.flatMap((m) => address(m.alias) ?? []))],
      github: members.filter((m) => !address(m.alias)).map((m) => m.alias),
      records: members.reduce((n, m) => n + m.count, 0),
    };
  });
}

export function peopleDocuments(
  people: ReturnType<typeof consolidate>,
  rolesByKey?: Map<string, string[]>,
): Document[] {
  const used = new Set<string>();
  return people.map((p) => {
    let id = `people/${p.personId ?? p.name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`;
    while (used.has(id)) id += "-";
    used.add(id);
    const roleSet = new Set<string>();
    if (rolesByKey) {
      if (p.personId) for (const r of rolesByKey.get(`id:${p.personId}`) ?? []) roleSet.add(r);
      for (const e of p.emails) for (const r of rolesByKey.get(`email:${e}`) ?? []) roleSet.add(r);
    }
    const roles = [...roleSet];
    const automated = isAutomatedIdentity(p.name, p.emails, p.aliases);
    return {
      id,
      kind: "people",
      title: p.name,
      text: [
        ...(roles.length ? [`Roles: ${roles.join(", ")}`] : []),
        `Records: ${p.records}`,
        `Emails: ${p.emails.join(", ")}`,
        `GitHub: ${p.github.join(", ")}`,
        "Aliases:",
        ...p.aliases.map((a) => `- ${a}`),
      ].join("\n"),
      url: p.personId ? `https://datatracker.ietf.org/person/${p.personId}/` : "",
      ...(roles.length ? { labels: roles } : {}),
      metadata: {
        personId: p.personId ?? null,
        aliases: p.aliases,
        emails: p.emails,
        github: p.github,
        records: p.records,
        roles,
        ...(automated ? { automated: true } : {}),
        linkedBy: p.personId ? "datatracker" : "name",
      },
    };
  });
}
