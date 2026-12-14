// Read-only GitHub.com adapter. A connection is bound to exactly one repository.
export function github(request, { repo }) {
  if (!/^[\w-][\w.-]*\/[\w-][\w.-]*$/.test(repo)) throw Error('Expected GitHub owner/repository');
  const base = `repos/${repo}/issues`, url = `https://github.com/${repo}`;
  const project = { id: repo, title: repo, url };
  function map(issue) {
    if (!Number.isSafeInteger(issue.number) || issue.number < 1 || issue.pull_request) throw Error('Not a GitHub issue');
    return { id: String(issue.number), title: issue.title, description: issue.body, project: repo, nativeStatus: issue.state,
      completed: issue.state === 'closed', url: `${url}/issues/${issue.number}`, author: issue.user?.login,
      assignees: (issue.assignees ?? []).map(a => a.login) };
  }
  return {
    list_projects: () => [project],
    get_project: a => { if (a.project !== repo) throw Error('Unknown GitHub project'); return project; },
    async get_task({ task, signal }) {
      if (!/^[1-9]\d*$/.test(task)) throw Error('Invalid issue number');
      return map(await request(`${base}/${task}`, {signal}));
    },
    async list_tasks({ completed, signal }) {
      const state = completed === undefined ? 'all' : completed ? 'closed' : 'open';
      const rows = new Map();
      for (let page=1; page<=50; page++) {
        const issues = await request(`${base}?state=${state}&per_page=100&page=${page}`, {signal});
        for (const i of issues) if (!i.pull_request) rows.set(i.number, map(i));
        if (issues.length < 100) return [...rows.values()];
      }
      throw Error('Incomplete GitHub issue history');
    },
  };
}
