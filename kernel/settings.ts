// A role's own settings block, or none. The one place a role's profile is read from settings.

type Json = Record<string, any>;

export const roleProfile = (role: string, settings: Json): Json =>
  (settings?.[role] && typeof settings[role] === "object" ? settings[role] : {});
