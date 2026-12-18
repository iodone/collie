// The reach map: what this machine reaches (herdr-core links and ssh it can log into, one way as
// each machine sees it), and the routes over it. Pure: the map is passed in.

export type Json = Record<string, any>;

export type Node = Json & { links?: Json[]; assistants?: Json[]; core?: Json | null };
export type Route = { how: string; to: string };

/** Every machine in the map once (by its herdr-core id), with the route that reaches it from
 *  here: [{node, route, name}]. Shorter routes first, herdr-core links before ssh. */
export function nodes(graph: Node | null | undefined): { node: Node; route: Route[]; name: string }[] {
  const out: { node: Node; route: Route[]; name: string }[] = [];
  const seen = new Set<string>();
  let level: [Node, Route[]][] = graph ? [[graph, []]] : [];
  while (level.length > 0) {
    const next: [Node, Route[]][] = [];
    for (const [node, route] of level) {
      const key = node.core?.id ?? `host:${node.host}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ node, route, name: route.length > 0 ? route[route.length - 1].to : "here" });
      const links = [...(node.links ?? [])].sort((a, b) => (a.how !== "herdr-core" ? 1 : 0) - (b.how !== "herdr-core" ? 1 : 0));
      for (const link of links) {
        if (link.next && typeof link.next === "object" && link.next.links !== null && link.next.links !== undefined) {
          next.push([link.next, [...route, { how: link.how, to: link.to }]]);
        }
      }
    }
    level = next;
  }
  return out;
}

/** How a route is written: laptop, or laptop>vm-x for a hop (each name as the machine before it
 *  calls the next). */
export const routeText = (route: Route[]): string => route.map((hop) => hop.to).join(">");

/** Every link in the map, as seen from where it starts. */
export function edges(graph: Node | null | undefined): Json[] {
  const rows: Json[] = [];
  for (const { node, route } of nodes(graph)) {
    const from = node.core ?? {};
    for (const link of node.links ?? []) {
      rows.push({
        from: from.name ?? node.host, from_route: routeText(route), to: link.to, how: link.how, ok: Boolean(link.ok),
        state: link.state ?? null, over: link.over ?? null, target: link.target ?? null, core: link.core || link.next?.core?.name || null,
      });
    }
  }
  return rows;
}

export type Row = Json & { target: string; route: string | null; space?: string; space_name?: string };

/** The Coordinator a target names: a chat's #-mention whole or its target, a space, a space name. */
export function find(rows: Row[], target: string): Row[] {
  let t = target.trim();
  const mention = /^\[#[^\]]*\]\(space:([^)\s]+)\)$/.exec(t);
  t = mention ? mention[1] : t.replace(/^space:/, "").replace(/^#/, "");
  const hits = rows.filter((row) => [row.target, row.space, row.route ? `${row.route}/${row.space}` : row.space].includes(t));
  if (hits.length > 0) return hits;
  return rows.filter((row) => t === row.space_name || (row.route !== null && row.route !== undefined && t === `${row.route}/${row.space_name}`));
}

/** The route (as written from the start machine) along links the map knows, or null. */
export function pathBack(graph: Node | null | undefined, startId: string, goalId: string): string[] | null {
  const by = new Map<string, Node>();
  for (const { node } of nodes(graph)) {
    const id = node.core?.id;
    if (id) by.set(id, node);
  }
  let level: [string, string[]][] = [[startId, []]];
  const seen = new Set([startId]);
  while (level.length > 0) {
    const next: [string, string[]][] = [];
    for (const [id, route] of level) {
      if (id === goalId) return route;
      for (const link of by.get(id)?.links ?? []) {
        if (link.ok && link.id && ["herdr-core", "ssh"].includes(link.how) && !seen.has(link.id)) {
          seen.add(link.id);
          next.push([link.id, [...route, link.to]]);
        }
      }
    }
    level = next;
  }
  return null;
}

/** The argv that runs inner on the last machine of the route, through each hop as it allows. */
export function hops(names: string[], hows: string[], inner: string[]): string[] {
  let argv = inner;
  for (let i = names.length - 1; i >= 0; i--) {
    const [to, how] = [names[i], hows[i]];
    argv = how === "herdr-core"
      ? ["hc", "exec", "--on", to, "--", ...argv]
      : ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=5", to, argv.map((part) => (/[^\w@%+=:,./-]/.test(part) ? `'${part.replaceAll("'", `'\\''`)}'` : part)).join(" ")];
  }
  return argv;
}
