export type Secrets = {
  OPENSTREETMAP_ID: string;
  OPENSTREETMAP_SECRET: string;
  SESSION_SECRET: string;
};

export type Bindings = CloudflareBindings & Secrets;

export type SessionUser = {
  id: number;
  displayName: string;
};

export type AppEnv = {
  Bindings: Bindings;
  Variables: {
    user: SessionUser;
  };
};
