type ServiceIdentity = { id: string; version: string };
type ServiceType = 'string' | 'string[]';
export type PluginCapability =
  | 'services.call'
  | 'services.selectFile'
  | 'jobs.submit'
  | 'jobs.submitFile'
  | 'notifications.show'
  | 'launcher.desktop'
  | 'webSession.use';

/** Version 1 author and packaged manifest. The build tool resolves author entrypoints to package paths. */
export interface IndependentPluginManifest {
  schemaVersion: 1;
  packageFormat: 1;
  id: string;
  name: string;
  description?: string;
  version: string;
  publisher: string;
  hostApi: string;
  uiRuntime?: string;
  platforms: ['darwin/arm64'];
  entrypoints: { view?: string; backend?: string; migrate?: string };
  styles?: string[];
  uiResources?: string[];
  views: Array<{
    type: string;
    title: string;
    description?: string;
    icon?: string;
    starter?: boolean;
    configVersion?: number;
    stateVersion?: number;
  }>;
  services?: Array<ServiceIdentity & {
    methods: Record<string, { input: ServiceType; output: ServiceType; invalidates?: boolean }>;
  }>;
  usesServices?: Array<ServiceIdentity & { provider?: string; optional?: boolean }>;
  jobs?: Array<{
    type: string;
    title: string;
    service: string;
    version: string;
    method: string;
    cancellable?: boolean;
    timeoutMs?: number;
  }>;
  backgroundMode?: 'on-demand' | 'resident';
  activationEvents?: Array<'onAppStart'>;
  requestedCapabilities?: PluginCapability[];
  webSession?: {origins: string[]; requests: Array<{origin: string; path: string; methods: Array<'GET' | 'POST'>}>};
  databaseVersion?: number;
  backupDatabase?: string;
}
