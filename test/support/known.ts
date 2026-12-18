// What the ledger answers about an input it already holds, for a pipeline test that has no ledger.

type Json = Record<string, any>;

/** `known` is the ledger's answer; `ingest` is the pipeline plus the service's append after it. */
export function ledgerKnown(): {
  known: (source: string, key: string) => Json | null;
  ingest: (ingress: { ingest(input: Json): Json }) => (input: Json) => Json;
} {
  const seen = new Map<string, Json>();
  return {
    known: (source, key) => seen.get(`${source}:${key}`) ?? null,
    ingest: (ingress) => (input) => {
      const verdict = ingress.ingest(input);
      seen.set(`${input.source}:${input.key}`, input);
      return verdict;
    },
  };
}
