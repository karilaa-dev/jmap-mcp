import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import assert from 'node:assert/strict'

const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8' }).trim()

export async function lab(callback) {
  const password = randomBytes(22).toString('hex')
  const name = 'jmap-mcp-test-' + randomBytes(6).toString('hex')
  const image = 'stalwartlabs/stalwart:v1.3.0'
  const admin = 'Basic ' + Buffer.from('admin:' + password).toString('base64')
  docker(
    'run',
    '-d',
    '--rm',
    '--name',
    name,
    '-p',
    '127.0.0.1::8080',
    '-e',
    'STALWART_RECOVERY_ADMIN=admin:' + password,
    '--entrypoint',
    'sh',
    image,
    '-ec',
    `
      echo '{"@type":"RocksDb","path":"/tmp/mail"}' > /tmp/config.json
      STALWART_RECOVERY_MODE=1 stalwart -c /tmp/config.json &
      pid=$!
      until test -f /tmp/url; do sleep .2; done
      kill -TERM $pid
      wait $pid || true
      unset STALWART_RECOVERY_ADMIN
      export STALWART_PUBLIC_URL=$(cat /tmp/url)
      exec stalwart -c /tmp/config.json
    `,
  )
  try {
    const base = 'http://' + docker('port', name, '8080/tcp')
    const wait = async (path, ok) => {
      for (let i = 0; i < 460; i++) {
        try {
          const r = await fetch(base + path, { signal: AbortSignal.timeout(1000), redirect: 'manual' })
          if (await ok(r)) return
        } catch {}
        await sleep(250)
      }
      throw Error('Stalwart did not start on ' + path + ' ' + docker('logs', '--tail', '5', name))
    }
    await wait('/.well-known/oauth-authorization-server', (r) => r.ok)
    const set = async (type, params) => {
      const r = await fetch(base + '/jmap/', {
        method: 'POST',
        headers: { authorization: admin, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          using: ['urn:ietf:params:jmap:core', 'urn:stalwart:jmap'],
          methodCalls: [['x:' + type + '/set', params, '0']],
        }),
      })
      const [method, data] = (await r.json()).methodResponses[0]
      assert.equal(method, 'x:' + type + '/set', JSON.stringify(data))
      assert.ok(!data.notCreated && !data.notUpdated, JSON.stringify(data))
      return data.created
    }
    const domainId = (
      await set('Domain', {
        create: {
          d: {
            name: 'example.test',
            certificateManagement: { '@type': 'Manual' },
            dkimManagement: { '@type': 'Manual' },
            dnsManagement: { '@type': 'Manual' },
          },
        },
      })
    ).d.id
    await set('SystemSettings', {
      update: { singleton: { defaultDomainId: domainId, defaultHostname: 'mail.example.test' } },
    })
    await set('NetworkListener', {
      create: { l: { name: 'http', protocol: 'http', bind: { '0.0.0.0:8080': true }, implicitTls: false } },
    })
    const user = (name) => ({
      '@type': 'User',
      name,
      domainId,
      credentials: { 0: { '@type': 'Password', secret: password } },
      aliases: { 0: { name: name + '-alias', domainId } },
    })
    await set('Account', { create: { a: user('alice'), b: user('bob') } })
    await set('OAuthClient', {
      create: {
        c: {
          description: 'JMAP MCP',
          clientId: 'jmap-mcp',
          redirectUris: { [callback]: true },
          scopes: { mail: true },
        },
      },
    })
    docker('exec', name, 'sh', '-c', 'echo ' + base + ' > /tmp/url')
    await sleep(1400)
    await wait(
      '/.well-known/oauth-authorization-server',
      async (r) => r.ok && (await r.json()).issuer === base,
    )
    return { base, password, stop: () => docker('rm', '-f', name) }
  } catch (error) {
    docker('rm', '-f', name)
    throw error
  }
}
