/**
 * The job API's public surface. Paths are relative to where the host mounts
 * the handler: the node serves them under `/job/<jobAddress>`.
 */
export const JOB_RUNTIME_PATHS = {
  /** GET — SSE stream of the redacted flow state + operations status. */
  info: '/info',
  /** GET — the final flow state, once the job is `waiting-for-result`. */
  results: '/results',
  /** GET the resolved definition / POST to set (api-listen) or update mid-job. */
  jobDefinition: '/job-definition',
  /** GET — all operation statuses. */
  ops: '/ops',
  /** GET — one operation's status. */
  op: '/ops/:opId',
  /** GET — the current group's operation statuses. */
  currentGroup: '/group/current',
  /** GET — a group's operation statuses. */
  group: '/group/:group',
  /** POST — restart / stop a group's operations. */
  restartGroup: '/group/:group/restart',
  stopGroup: '/group/:group/stop',
  /** POST — restart / stop one operation. */
  restartOperation: '/group/:group/operation/:opId/restart',
  stopOperation: '/group/:group/operation/:opId/stop',
  /** GET — exposed service URLs + tunnel status. */
  endpoints: '/endpoints',
  /** GET — sampled stats (query: interval, start, end). */
  stats: '/stats',
  /** GET — SSE stream of stats (query: interval). */
  statsStream: '/stats/stream',
  /** POST — stop the job. */
  stop: '/stop',
  /** POST — authorize an SSH key (body: sshPublicKey, optional expiresAt). */
  sshAuthorize: '/ssh/authorize',
  /** GET the job's SSH keys / DELETE one (body: sshPublicKey). */
  sshKeys: '/ssh/keys',
  /** GET — list mounted volumes / POST — dynamically mount a volume. */
  volumes: '/volumes',
  /** DELETE — flush and unmount a mounted volume by name. */
  volume: '/volumes/:name',
  /** GET — list directory entries / DELETE — remove a file or directory. */
  files: '/files',
  /** GET — container filesystem context (`workingDir`, `mounts`). */
  filesInfo: '/files/info',
  /** GET — stat metadata for a single container path. */
  filesStat: '/files/stat',
  /** GET — container filesystem diff (`added` / `modified` / `deleted`). */
  filesChanges: '/files/changes',
  /** GET — stream a file (raw) or directory (`.tar.gz`). */
  filesDownload: '/files/download',
  /** POST — issue a short-lived, single-use browser download token. */
  filesDownloadToken: '/files/download-token',
  /** PUT — stream a file upload into a container directory. */
  filesUpload: '/files/upload',
  /** POST — create a directory inside a container. */
  filesMkdir: '/files/mkdir',
  /** POST — rename or move a file/directory inside a container. */
  filesMove: '/files/move',
} as const;

/** WS message paths (the `{path, header, body}` subscribe protocol). */
export const JOB_RUNTIME_WS_PATHS = {
  /** Host log stream (the node log). */
  log: '/log',
  /** Task (container) log stream, filterable by group/op/type. History is
   * replayed first: the newest 5000 lines, fewer with `limit`, trimmed by
   * `since`. */
  flowLog: '/flog',
  /** Job state stream (job owner only). */
  status: '/status',
  /** Interactive shell in a job container, authorized by a wallet-signed
   * terminal grant in the body (no header). */
  terminal: '/terminal',
} as const;

