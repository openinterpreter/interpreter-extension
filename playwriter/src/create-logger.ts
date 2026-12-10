import fs from 'node:fs'
import util from 'node:util'
import stripAnsi from 'strip-ansi'
import { LOG_FILE_PATH, PRIVATE_FILE_MODE, preparePrivateLogFile } from './utils.js'

export type Logger = {
  log(...args: unknown[]): Promise<void>
  error(...args: unknown[]): Promise<void>
  logFilePath: string
}

export function createFileLogger({ logFilePath }: { logFilePath?: string } = {}): Logger {
  const resolvedLogFilePath = logFilePath || LOG_FILE_PATH
  preparePrivateLogFile(resolvedLogFilePath)

  let queue: Promise<void> = Promise.resolve()

  const log = (...args: unknown[]): Promise<void> => {
    const message = args
      .map((arg) =>
        typeof arg === 'string' ? arg : util.inspect(arg, { depth: null, colors: false, maxStringLength: 1000 }),
      )
      .join(' ')
    queue = queue.then(() =>
      fs.promises.appendFile(resolvedLogFilePath, stripAnsi(message) + '\n', { mode: PRIVATE_FILE_MODE }),
    )
    return queue
  }

  return {
    log,
    error: log,
    logFilePath: resolvedLogFilePath,
  }
}
