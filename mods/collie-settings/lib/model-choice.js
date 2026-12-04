// Convert one saved Coordinator/Role profile to the shared chat model-menu selection.
export function choiceFor(profile, data) {
  const requested = profile?.cli ?? profile?.agent ?? "claude";
  const agent = data.menus[requested] ? requested : data.defaults.agent;
  const menu = data.menus[agent] ?? { models: [] };
  const custom = profile?.model && profile.model !== "default" ? profile.model : null;
  const fallback = agent === data.defaults.agent ? data.defaults.model : menu.models[0]?.id ?? null;
  const model = custom ?? fallback ?? menu.models[0]?.id ?? null;
  const selected = menu.models.find((item) => item.id === model) ?? null;
  const effort = profile?.effort && (!selected || selected.efforts.includes(profile.effort))
    ? profile.effort : selected?.defaultEffort ?? null;
  return {
    agent, model, effort,
    fast: Boolean(profile?.fast),
    perm: profile?.perm ?? data.permDefault[agent] ?? null,
  };
}
