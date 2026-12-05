const root = (home) => String(home ?? "").replace(/\/+$/, "");
export const coordinatorPath = (home) => `${root(home)}/.config/collie/coordinator.json`;

export const taskSettingsPath = (home) => `${root(home)}/.config/collie/settings.json`;
