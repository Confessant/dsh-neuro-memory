// Configuration defaults + loading. Every path in the loaded config is absolute.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
// Public defaults use placeholders; copy config.example.json to config.json and set local paths.
export const DSH_EXE_DEFAULT = 'C:/Users/YOUR_USER/AppData/Local/Programs/DeepSeek Harness/DeepSeek Harness.exe'
export const DSH_BIN_DEFAULT = 'C:/Users/YOUR_USER/AppData/Local/Programs/DeepSeek Harness/resources/app.asar/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js'
export const NEURO_HOME_DEFAULT = 'C:/Users/YOUR_USER/.dsh/neuro-memory'

export function defaultConfig() {
  return {
    cycleMs: 300000,
    heartbeatMs: 5000,
    commandPollMs: 300,
    commandWaitMs: 20000,
    dataDir: 'data',
    sources: {
      snapshot: `${NEURO_HOME_DEFAULT}/state/snapshot.json`,
      rawDir: `${NEURO_HOME_DEFAULT}/raw`,
      evolution: `${NEURO_HOME_DEFAULT}/evolution/evolution.jsonl`,
      maxRawFilesPerCycle: 30,
      maxRawBytesPerCycle: 8 * 1024 * 1024,
      maxReadRetries: 3,
      retryDelayMs: 120,
    },
    inbox: {
      maxPending: 200,
      maxEventsPerBatch: 30,
      maxFieldChars: 420,
      promptCharBudget: 16000,
    },
    dsh: {
      exe: DSH_EXE_DEFAULT,
      binJs: DSH_BIN_DEFAULT,
    },
    model: {
      enabled: true,
      profile: 'headless',
      homeDir: 'data/dsh-home',
      cwd: 'data/model-cwd',
      overlayFile: 'data/dsh-overlay.yml',
      credentialsSource: 'C:/Users/YOUR_USER/.dsh/.credentials.yaml',
      provider: 'deepseek-account',
      model: 'deepseek-flash',
      reasoningEffort: 'low',
      permissionMode: 'read-only',
      approvalPolicy: 'never',
      timeoutMs: 180000,
      maxRetries: 1,
      retryDelayMs: 2000,
      maxCallsPerHour: 6,
      maxCallsPerDay: 30,
      minIntervalMs: 20000,
      failureBackoffMs: 30000,
      maxFailureBackoffMs: 900000,
      maxBatchAttempts: 3,
      maxStdoutBytes: 16 * 1024 * 1024,
      maxStderrBytes: 256 * 1024,
      keepRawOutput: true,
      rawOutputTailChars: 200000,
    },
    playbook: {
      minChars: 120,
      maxChars: 6000,
      evaluateAfterCycles: 2,
      minNewEpisodes: 2,
      maxWaitMs: 24 * 60 * 60 * 1000,
      rateTolerance: 0.1,
    },
  }
}

export function deepMerge(base, override) {
  if (override === undefined || override === null) return base
  if (Array.isArray(base) || typeof base !== 'object' || base === null) return override
  if (typeof override !== 'object' || Array.isArray(override)) return override
  const out = { ...base }
  for (const [key, value] of Object.entries(override)) {
    out[key] = key in base ? deepMerge(base[key], value) : value
  }
  return out
}

function resolveMaybe(rootDir, p, fallback) {
  const value = p ?? fallback
  return path.isAbsolute(value) ? path.normalize(value) : path.resolve(rootDir, value)
}

export function loadConfig({ rootDir = ROOT_DIR, configPath } = {}) {
  const base = defaultConfig()
  let user = {}
  const file = configPath ? path.resolve(configPath) : path.join(rootDir, 'config.json')
  if (fs.existsSync(file)) {
    user = JSON.parse(fs.readFileSync(file, 'utf8'))
  } else if (configPath) {
    throw new Error(`config file not found: ${file}`)
  }
  const cfg = deepMerge(base, user)
  cfg.rootDir = rootDir
  cfg.configPath = file
  cfg.dataDir = resolveMaybe(rootDir, cfg.dataDir)
  cfg.sources.snapshot = resolveMaybe(rootDir, cfg.sources.snapshot)
  cfg.sources.rawDir = resolveMaybe(rootDir, cfg.sources.rawDir)
  cfg.sources.evolution = resolveMaybe(rootDir, cfg.sources.evolution)
  cfg.model.homeDir = resolveMaybe(rootDir, cfg.model.homeDir)
  cfg.model.cwd = resolveMaybe(rootDir, cfg.model.cwd)
  cfg.model.overlayFile = resolveMaybe(rootDir, cfg.model.overlayFile)
  cfg.model.credentialsSource = resolveMaybe(rootDir, cfg.model.credentialsSource)
  cfg.dsh.exe = resolveMaybe(rootDir, cfg.dsh.exe)
  cfg.dsh.binJs = resolveMaybe(rootDir, cfg.dsh.binJs)
  // Keep sane lower bounds for production; tests may pass small values directly to the engine.
  return cfg
}

export function derivePaths(cfg) {
  const data = cfg.dataDir
  const run = path.join(data, 'run')
  return {
    data,
    state: path.join(data, 'state.json'),
    stateBak: path.join(data, 'state.json.bak'),
    heartbeat: path.join(data, 'heartbeat.json'),
    journal: path.join(data, 'journal.jsonl'),
    playbookDir: path.join(data, 'playbook'),
    modelCallsDir: path.join(data, 'model-calls'),
    runDir: run,
    lock: path.join(run, 'agent.lock'),
    wakeFlag: path.join(run, 'wake.flag'),
    stopFlag: path.join(run, 'stop.flag'),
    wrapperPid: path.join(run, 'wrapper.pid'),
    commandsDir: path.join(data, 'commands'),
    commandResultsDir: path.join(data, 'commands', 'results'),
    logsDir: path.join(data, 'logs'),
  }
}
