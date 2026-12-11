// Operator surface for the due-dispatch settings (TUI and any chat): `/work-items-due`.
// Without arguments and with a TUI the command opens a menu; with arguments it is scriptable.
const KEYS = { enabled: 'bool', mode: 'str', time: 'str', timezone: 'str', pollSeconds: 'int', principal: 'str', defaultGroup: 'str' };
const parse = (type, v) => type === 'bool' ? (['true', 'on', 'yes', '1'].includes(v) ? true : ['false', 'off', 'no', '0'].includes(v) ? false : (() => { throw Error('Use on or off'); })()) : type === 'int' ? Number(v) : v;
const without = (list, v) => list.filter(x => x !== v);
const add = (list, v) => list.includes(v) ? list : [...list, v];

export function dueCommand(settings, run) {
  const show = c => JSON.stringify(c, null, 2);
  async function apply(args) {
    const [cmd = 'show', a, b, ...rest] = args.trim().split(/\s+/).filter(Boolean);
    const c = settings.get();
    if (cmd === 'show') return show(c);
    if (cmd === 'run') return JSON.stringify(await run());
    if (cmd === 'set' && KEYS[a] && b !== undefined) return show(await settings.set({ [a]: parse(KEYS[a], b) }));
    if ((cmd === 'allow' || cmd === 'deny') && ['add', 'remove'].includes(a) && b) return show(await settings.set({ [cmd]: (a === 'add' ? add : without)(c[cmd], b) }));
    if (cmd === 'group' && a === 'set' && b && ['full', 'notify', 'ignore'].includes(rest[0])) {
      const groups = c.groups.some(g => g.id === b) ? c.groups.map(g => g.id === b ? { ...g, permission: rest[0] } : g) : [...c.groups, { id: b, label: b, permission: rest[0], authors: [] }];
      return show(await settings.set({ groups }));
    }
    if (cmd === 'group' && ['member-add', 'member-remove'].includes(a) && b && rest[0]) {
      if (!c.groups.some(g => g.id === b)) throw Error('Unknown group');
      return show(await settings.set({ groups: c.groups.map(g => g.id === b ? { ...g, authors: (a === 'member-add' ? add : without)(g.authors, rest[0]) } : g) }));
    }
    if (cmd === 'self' && a && b) return show(await settings.set({ self: { ...c.self, [a]: b } }));
    throw Error('Usage: show | run | set <enabled|mode|time|timezone|pollSeconds|principal|defaultGroup> <value> | allow|deny add|remove <connection:author> | group set <id> <full|notify|ignore> | group member-add|member-remove <id> <connection:author> | self <connection> <user id>');
  }
  async function menu(ui) {
    for (;;) {
      const c = settings.get();
      const pick = await ui.select(`Due tasks: ${c.enabled ? 'on' : 'off'}, ${c.mode}, ${c.time}${c.timezone ? ` ${c.timezone}` : ''}, default ${c.defaultGroup}`, [
        { id: 'enabled', label: c.enabled ? 'Turn off' : 'Turn on' }, { id: 'mode', label: `Session: ${c.mode} (toggle)` }, { id: 'time', label: `Time of day: ${c.time}` },
        { id: 'timezone', label: `Time zone: ${c.timezone ?? 'host'}` }, { id: 'defaultGroup', label: `Unknown authors: ${c.defaultGroup}` },
        { id: 'allow', label: 'Add trusted author (connection:id)' }, { id: 'deny', label: 'Add blocked author (connection:id)' }, { id: 'show', label: 'Show all' }, { id: 'done', label: 'Done' }]);
      if (pick === 'done') return 'Saved';
      if (pick === 'show') { ui.notify(show(c)); continue; }
      try {
        if (pick === 'enabled') await settings.set({ enabled: !c.enabled });
        else if (pick === 'mode') await settings.set({ mode: c.mode === 'visible' ? 'invisible' : 'visible' });
        else if (pick === 'defaultGroup') await settings.set({ defaultGroup: await ui.select('Unknown authors may', [{ id: 'full', label: 'run with full rights' }, { id: 'notify', label: 'only notify' }, { id: 'ignore', label: 'be ignored' }]) });
        else if (pick === 'allow' || pick === 'deny') { const v = (await ui.prompt('Author key, e.g. todoist:12345')).trim(); if (v) await settings.set({ [pick]: add(c[pick], v) }); }
        else { const v = (await ui.prompt(pick === 'time' ? 'Time HH:MM' : 'IANA zone, e.g. Europe/Berlin')).trim(); if (v) await settings.set({ [pick]: v }); }
      } catch (e) { ui.notify(`Refused: ${e.message}`); }
    }
  }
  return { name: 'work-items-due', admin: true, help: 'Due-task dispatch: show | run | set | allow | deny | group | self (no arguments opens a menu in the TUI)',
    async run(args, ctx) { return !args.trim() && ctx?.ui ? menu(ctx.ui) : apply(args); } };
}
