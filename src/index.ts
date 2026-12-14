import { config } from './config.ts'
import { createApp } from './app.ts'
process.umask(0o077)
const c = config()
const service = await createApp(c)
const server = service.app.listen(c.port, c.host, () =>
  console.log('JMAP Mail listening on ' + c.host + ':' + c.port),
)
for (const signal of ['SIGTERM', 'SIGINT'])
  process.once(signal, () => {
    server.close(() => {
      service.close()
      process.exit(0)
    })
  })
