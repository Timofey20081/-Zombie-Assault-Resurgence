# Merge steam.js into the deployed telegram-connector worker (already has the moderator) -> single file for CF.
# python3 build.py ../tg-moderator/worker.deployed.js steam.js worker.js
import sys
base, steam, out = sys.argv[1:4]
w = open(base).read(); s = open(steam).read()
def rep(old, new):
    global w
    assert w.count(old) == 1, old
    w = w.replace(old, new)
rep('''    ctx.waitUntil(cron(env).catch((e) => console.log("cron error: " + (e.stack || e))));''',
    '''    ctx.waitUntil(cron(env).catch((e) => console.log("cron error: " + (e.stack || e))));
    ctx.waitUntil(steamCron(env, event).catch((e) => console.log("steam cron error: " + (e.stack || e))));''')
rep('''        return { jsonrpc: "2.0", id, error: { code: -32602, message: `Unknown tool ${name}` } };''',
    '''        if (name.startsWith("steam_")) { const r = await steamTool(env, name, a); if (r !== undefined) return text(r); }
        return { jsonrpc: "2.0", id, error: { code: -32602, message: `Unknown tool ${name}` } };''')
rep('''    case "tools/list":
      return ok({ tools: TOOLS });''', '''    case "tools/list":
      return ok({ tools: [...TOOLS, ...STEAM_TOOLS] });''')
w = w.replace("// ======== Connector ========", "// ======== Steam build watcher (steam-watch/steam.js) ========\n" + s + "\n// ======== Connector ========", 1)
assert "STEAM_TOOLS = [" in w
open(out, 'w').write(w)
