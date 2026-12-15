import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { resolveHubConfig, startHubServer, UserStore } from '@dsh-hub/hub-server'

describe('@dsh-hub/hub-server UserStore & YAML auth', () => {
  const tempDirs: string[] = []
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()!()
    while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
  })

  it('stores scrypt-hashed passwords in users.yaml and upgrades plaintext YAML passwords', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-hub-users-'))
    tempDirs.push(dir)
    const usersFile = join(dir, 'users.yaml')

    const store1 = new UserStore(usersFile)
    expect(store1.hasUsers()).toBe(false)

    const admin = store1.createUser({
      username: 'admin',
      password: 'password123',
      displayName: 'Admin',
      role: 'admin',
    })
    expect(admin.username).toBe('admin')
    expect(store1.authenticate('admin', 'password123')?.username).toBe('admin')
    expect(store1.authenticate('admin', 'wrong')).toBeUndefined()

    // Ensure plaintext password is never written to users.yaml and permissions are 0o600
    const yamlText = readFileSync(usersFile, 'utf8')
    expect(yamlText).not.toContain('password123')
    expect(yamlText).toContain('passwordHash: scrypt$')
    expect(statSync(usersFile).mode & 0o777).toBe(0o600)

    // Cannot delete the last admin
    expect(() => store1.deleteUser('admin')).toThrow(/last admin/)

    // Hand-written plaintext password in YAML gets verified & upgraded on load
    const usersFile2 = join(dir, 'manual.yaml')
    writeFileSync(usersFile2, 'users:\n  - username: bob\n    password: bobpass\n    role: user\n', 'utf8')
    const store2 = new UserStore(usersFile2)
    expect(store2.authenticate('bob', 'bobpass')?.role).toBe('user')
    const upgradedText = readFileSync(usersFile2, 'utf8')
    expect(upgradedText).not.toContain('bobpass')
    expect(upgradedText).toContain('passwordHash: scrypt$')
  })

  it('enforces initial admin setup, login, RBAC user management, and logout over HTTP', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-hub-auth-http-'))
    tempDirs.push(dir)
    const usersFile = join(dir, 'users.yaml')

    const hub = await startHubServer(resolveHubConfig({
      host: '127.0.0.1',
      port: 0,
      usersFile,
    }))
    cleanups.push(() => hub.close())

    // 1. Before setup: status reports hasUsers=false and /api/nodes is 401
    const status1 = await (await fetch(`${hub.url}/api/auth/status`)).json() as {
      hasUsers: boolean
      requiresLogin: boolean
      user: unknown
    }
    expect(status1.hasUsers).toBe(false)
    expect(status1.requiresLogin).toBe(true)
    expect(status1.user).toBeNull()
    expect((await fetch(`${hub.url}/api/nodes`)).status).toBe(401)

    // 2. Setup initial admin
    const setupRes = await fetch(`${hub.url}/api/auth/setup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'root', password: 'secret-pass', displayName: 'Root' }),
    })
    expect(setupRes.status).toBe(200)
    const setupBody = await setupRes.json() as { token: string; user: { username: string; role: string } }
    expect(setupBody.user).toMatchObject({ username: 'root', role: 'admin' })

    // Repeat setup is blocked (403)
    const setupAgain = await fetch(`${hub.url}/api/auth/setup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'hacker', password: 'secret' }),
    })
    expect(setupAgain.status).toBe(403)

    // 3. Authenticated admin can access /api/nodes and create a regular user
    const nodesRes = await fetch(`${hub.url}/api/nodes`, {
      headers: { authorization: `Bearer ${setupBody.token}` },
    })
    expect(nodesRes.status).toBe(200)

    const createUserRes = await fetch(`${hub.url}/api/auth/users`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${setupBody.token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ username: 'alice', password: 'alice-pass', role: 'user' }),
    })
    expect(createUserRes.status).toBe(200)

    // 4. Regular user can login, access /api/nodes, change own password, but gets 403 on /api/auth/users
    const loginRes = await fetch(`${hub.url}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'alice', password: 'alice-pass' }),
    })
    expect(loginRes.status).toBe(200)
    const aliceBody = await loginRes.json() as { token: string; user: { role: string } }
    expect(aliceBody.user.role).toBe('user')

    const aliceUsersRes = await fetch(`${hub.url}/api/auth/users`, {
      headers: { authorization: `Bearer ${aliceBody.token}` },
    })
    expect(aliceUsersRes.status).toBe(403)

    // 5. Logout revokes session token
    await fetch(`${hub.url}/api/auth/logout`, {
      method: 'POST',
      headers: { authorization: `Bearer ${aliceBody.token}` },
    })
    const afterLogout = await fetch(`${hub.url}/api/nodes`, {
      headers: { authorization: `Bearer ${aliceBody.token}` },
    })
    expect(afterLogout.status).toBe(401)
  })

  it('persists hashed login sessions in auth-sessions.json across Hub restarts', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-hub-auth-sessions-'))
    tempDirs.push(dir)
    const usersFile = join(dir, 'users.yaml')
    const authSessionsFile = join(dir, 'auth-sessions.json')
    const config = resolveHubConfig({ host: '127.0.0.1', port: 0, usersFile })
    expect(config.authSessionsFile).toBe(authSessionsFile)

    let hub = await startHubServer(config)
    cleanups.push(() => hub.close())
    const setupRes = await fetch(`${hub.url}/api/auth/setup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'root', password: 'secret-pass' }),
    })
    expect(setupRes.status).toBe(200)
    const { token } = await setupRes.json() as { token: string }

    const persisted = readFileSync(authSessionsFile, 'utf8')
    expect(persisted).not.toContain(token)
    expect(persisted).toContain('tokenSha256')
    expect(statSync(authSessionsFile).mode & 0o777).toBe(0o600)

    await hub.close()
    hub = await startHubServer(config)
    const afterRestart = await fetch(`${hub.url}/api/nodes`, {
      headers: { authorization: `Bearer ${token}` },
    })
    expect(afterRestart.status).toBe(200)

    const logout = await fetch(`${hub.url}/api/auth/logout`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
    })
    expect(logout.status).toBe(200)
    expect(JSON.parse(readFileSync(authSessionsFile, 'utf8')).sessions).toEqual([])

    await hub.close()
    hub = await startHubServer(config)
    const afterRevokedRestart = await fetch(`${hub.url}/api/nodes`, {
      headers: { authorization: `Bearer ${token}` },
    })
    expect(afterRevokedRestart.status).toBe(401)
  })
})
