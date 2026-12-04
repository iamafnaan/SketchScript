const Docker = require('dockerode')
const tar = require('tar-stream')
const { Writable } = require('stream')

const docker = new Docker()

// Hard caps so a single run (or a burst of runs) can't exhaust the host
const MAX_OUTPUT_BYTES = 64 * 1024
const MAX_CONCURRENT_EXECUTIONS = parseInt(process.env.MAX_CONCURRENT_EXECUTIONS, 10) || 3
let runningExecutions = 0

// Language configurations (ARM64 compatible).
// Containers run with NetworkMode 'none', so toolchains must be baked into the image
// (no `apk add` at run time).
const languageConfigs = {
  javascript: {
    image: 'node:18-alpine',
    command: ['node'],
    filename: 'code.js',
    timeout: 30000,
    memory: 256
  },
  python: {
    image: 'python:3.11-alpine',
    command: ['python'],
    filename: 'code.py',
    timeout: 30000,
    memory: 256
  },
  java: {
    image: 'amazoncorretto:11-alpine',
    command: ['sh', '-c', 'javac Main.java && java Main'],
    filename: 'Main.java',
    timeout: 45000,
    memory: 512
  },
  cpp: {
    image: 'gcc:13',
    command: ['sh', '-c', 'g++ -o main code.cpp && ./main'],
    filename: 'code.cpp',
    timeout: 60000,
    memory: 512
  },
  go: {
    image: 'golang:1.21-alpine',
    command: ['go', 'run'],
    filename: 'main.go',
    timeout: 30000,
    memory: 512
  },
  rust: {
    image: 'rust:1-alpine',
    command: ['sh', '-c', 'rustc main.rs && ./main'],
    filename: 'main.rs',
    timeout: 90000,
    memory: 512
  }
}

function hasLanguage(language) {
  return Object.prototype.hasOwnProperty.call(languageConfigs, language)
}

// Create a tar stream with the code file
function createTarStream(filename, code) {
  const pack = tar.pack()
  pack.entry({ name: filename }, code)
  pack.finalize()
  return pack
}

// Writable that keeps at most `limit` bytes and remembers whether it truncated
function createCollector(limit) {
  const chunks = []
  let size = 0
  let truncated = false
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      const room = limit - size
      if (room > 0) {
        const slice = chunk.length > room ? chunk.subarray(0, room) : chunk
        chunks.push(slice)
        size += slice.length
        if (slice.length < chunk.length) truncated = true
      } else {
        truncated = true
      }
      callback()
    }
  })
  stream.getText = () =>
    Buffer.concat(chunks).toString('utf8').trim() + (truncated ? '\n[output truncated]' : '')
  return stream
}

// Execute code in Docker container
async function executeCode(code, language) {
  if (!hasLanguage(language)) {
    throw new Error(`Unsupported language: ${language}`)
  }

  if (runningExecutions >= MAX_CONCURRENT_EXECUTIONS) {
    const busy = new Error('Code executor is busy, please try again shortly')
    busy.status = 429
    throw busy
  }

  const config = languageConfigs[language]
  const startTime = Date.now()
  let container = null
  runningExecutions++

  try {
    const tarStream = createTarStream(config.filename, code)
    const memoryBytes = config.memory * 1024 * 1024

    // Sandbox limits must live under HostConfig - the Docker API ignores them at the top level.
    container = await docker.createContainer({
      Image: config.image,
      Cmd: [...config.command, config.filename],
      WorkingDir: '/workspace',
      AttachStdout: true,
      AttachStderr: true,
      HostConfig: {
        NetworkMode: 'none',
        Memory: memoryBytes,
        MemorySwap: memoryBytes, // no swap
        NanoCpus: 1e9, // 1 CPU
        PidsLimit: 128, // fork-bomb guard
        CapDrop: ['ALL'],
        SecurityOpt: ['no-new-privileges'],
        AutoRemove: true
      }
    })

    await container.putArchive(tarStream, { path: '/workspace' })

    const stream = await container.attach({
      stream: true,
      stdout: true,
      stderr: true
    })

    const stdout = createCollector(MAX_OUTPUT_BYTES)
    const stderr = createCollector(MAX_OUTPUT_BYTES)
    // Properly demultiplexes Docker's framed stream (frames can span or share chunks)
    container.modem.demuxStream(stream, stdout, stderr)

    // Register the wait before start so the exit code isn't lost to AutoRemove
    const waitPromise = container.wait({ condition: 'next-exit' }).catch(() => null)
    await container.start()

    return await new Promise((resolve) => {
      let settled = false
      const finish = (result) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(result)
      }

      const timer = setTimeout(async () => {
        await container.kill().catch(() => {})
        finish({
          success: false,
          output: null,
          error: 'Execution timeout',
          executionTime: Date.now() - startTime,
          language,
          exitCode: -1
        })
      }, config.timeout)

      stream.on('end', async () => {
        const waitResult = await waitPromise
        const exitCode = waitResult && typeof waitResult.StatusCode === 'number' ? waitResult.StatusCode : null
        const out = stdout.getText()
        const err = stderr.getText()
        const success = exitCode === null ? !err : exitCode === 0

        finish({
          success,
          output: success ? [out, err].filter(Boolean).join('\n') || 'Code executed successfully' : out || null,
          error: success ? null : err || `Process exited with code ${exitCode}`,
          executionTime: Date.now() - startTime,
          language,
          exitCode: exitCode === null ? 0 : exitCode
        })
      })

      stream.on('error', (streamError) => {
        finish({
          success: false,
          output: null,
          error: streamError.message,
          executionTime: Date.now() - startTime,
          language,
          exitCode: -1
        })
      })
    })
  } catch (err) {
    // A container that was created but never started is not removed by AutoRemove
    if (container) {
      container.remove({ force: true }).catch(() => {})
    }

    return {
      success: false,
      output: null,
      error: err.message,
      executionTime: Date.now() - startTime,
      language,
      exitCode: -1
    }
  } finally {
    runningExecutions--
  }
}

// Pull required Docker images
async function pullImages() {
  console.log('Pulling Docker images for code execution...')
  
  for (const [language, config] of Object.entries(languageConfigs)) {
    try {
      console.log(`Pulling ${config.image} for ${language}...`)
      
      await new Promise((resolve, reject) => {
        docker.pull(config.image, (err, stream) => {
          if (err) return reject(err)
          
          docker.modem.followProgress(stream, (err, output) => {
            if (err) return reject(err)
            resolve(output)
          })
        })
      })
      
      console.log(`✓ ${config.image} pulled successfully`)
    } catch (error) {
      console.error(`✗ Failed to pull ${config.image}:`, error.message)
    }
  }
  
  console.log('Docker image pulling completed')
}

// Check Docker availability
async function checkDockerAvailability() {
  try {
    await docker.ping()
    console.log('Docker is available and responding')
    return true
  } catch (error) {
    console.error('Docker is not available:', error.message)
    return false
  }
}

// Get supported languages
function getSupportedLanguages() {
  return Object.keys(languageConfigs)
}

// Initialize code executor
async function initialize() {
  const dockerAvailable = await checkDockerAvailability()
  
  if (!dockerAvailable) {
    throw new Error('Docker is required for code execution but is not available')
  }
  
  // Pull images in background (don't wait)
  pullImages().catch(error => {
    console.error('Error pulling Docker images:', error)
  })
  
  return true
}

module.exports = {
  executeCode,
  hasLanguage,
  initialize,
  pullImages,
  checkDockerAvailability,
  getSupportedLanguages,
  languageConfigs
}