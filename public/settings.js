'use strict';
const configFields = {
  mandate: 'Company mandate',
  instructions: 'Operating instructions',
  companyPrinciples: 'Company operating principles',
  modelId: 'Bedrock model',
  reasoningEffort: 'Reasoning effort',
  xhighModelIds: 'Profiles approved for extra high effort',
  chatModelId: 'Chat model override',
  mailModelId: 'Email model override',
  initiativeModelId: 'Scheduled work model override',
  pulseSeconds: 'DM polling interval (seconds)',
  emailPollSeconds: 'Email polling interval (seconds)',
  groupPollSeconds: 'Group polling interval (seconds)',
  configPollSeconds: 'Configuration refresh (seconds)',
  inboxAwareness: 'Check inboxes during work',
  maxSteps: 'Maximum steps per pulse',
  sessionSeconds: 'Work session (seconds)',
  checkpointSeconds: 'Checkpoint interval (seconds)',
  recentSteps: 'Recent steps in context',
  autoContinue: 'Continue active work automatically',
  initiativeSeconds: 'Default initiative interval (seconds)',
  dependencySeconds: 'Dependency check (seconds)',
  standbySeconds: 'Maximum standby interval (seconds)',
  inactivitySeconds: 'Inactivity interval (seconds)',
  inactivityRecovery: 'Recover after inactivity',
  networkAccess: 'Web access',
};
const configSwitches = ['networkAccess', 'autoContinue', 'inboxAwareness', 'inactivityRecovery'];
const configDocuments = ['mandate', 'instructions', 'companyPrinciples'];
const profileHelp = 'Enable extra high effort (xhigh) only after verifying profile support in Bedrock. Other profiles use high when xhigh is requested.';
const routingHelp = 'An employee override takes precedence over a role, then the company. At the same level, the activity takes priority over the source, then the base model.';

function settingTitle(key) {
  if (configFields[key]) return configFields[key];
  return label(key.replace(/ModelId$/, ' model').replace(/ReasoningEffort$/, ' effort'));
}

function configurationGroups(scope, activities) {
  const groups = [
    ['Model and access', ['modelId','reasoningEffort','networkAccess', ...(scope==='company' ? ['xhighModelIds'] : [])],
      scope==='company' ? profileHelp : 'Extra high effort is available only for profiles approved in Company defaults.'],
    ['Messages and configuration', ['pulseSeconds','emailPollSeconds','groupPollSeconds','configPollSeconds','inboxAwareness'],
      'Employees check their own messages on separate timers. During work they can notice new messages between steps.'],
    ['Work sessions', ['maxSteps','sessionSeconds','checkpointSeconds','recentSteps','autoContinue'],
      'Session duration applies to all employees. Step limits and automatic continuation apply to the legacy worker. Codex employees schedule their own follow-ups.'],
    ['Initiative and recovery', ['initiativeSeconds','dependencySeconds','standbySeconds','inactivitySeconds','inactivityRecovery'],
      'Initiative, dependency and standby intervals schedule legacy checks. Codex employees wait for a delivery or an explicit reminder. Inactivity recovery covers work in progress.'],
    ['Model by activity', activities.flatMap(key => [key+'ModelId',key+'ReasoningEffort']), routingHelp],
    ['Model by source', ['chatModelId','mailModelId','initiativeModelId']],
    ['Guidance', configDocuments.filter(key => scope==='company' || key!=='companyPrinciples')],
  ];
  if(workforce?.runtime==='codex') {
    const legacy=new Set(['maxSteps','autoContinue','initiativeSeconds','dependencySeconds','standbySeconds']);
    for(const group of groups)group[1]=group[1].filter(key=>!legacy.has(key));
    groups.push(['Legacy fallback only', [...legacy],
      'These values do not limit native Codex tool calls or spend. Native turns use session duration, inactivity recovery and explicit reminders.']);
  }
  return groups;
}

function settingValue(key, value) {
  if (value == null) return key==='instructions' ? 'No additional instructions' : 'No override';
  if (Array.isArray(value)) return value.join(', ') || 'None';
  if (typeof value === 'boolean') return value ? 'Enabled' : 'Disabled';
  if (key==='companyPrinciples' && value.length>350)
    return el('details', {}, el('summary', {}, 'Read principles'), el('p', {class:'preserve-lines'},value));
  return String(value);
}

const currency = (cents) =>
  new Intl.NumberFormat(undefined, { style: 'currency', currency: 'USD' }).format(cents / 100);
async function settingsPage(token) {
  const tab = routeOption('tab') || 'configuration';
  const tabs = el(
    'div',
    { class: 'resource-tabs' },
    ...[
      ['configuration', 'Agent configuration'],
      ['policy', 'Hiring policy'],
      ['payments', 'Payment methods'],
      ['costs', 'AWS costs'],
      ['promotions', 'Promotions'],
    ].map(([id, name]) =>
      btn(
        name,
        () => {
          location.hash = routeTo('settings', { tab: id });
        },
        { 'aria-pressed': String(tab === id) },
      ),
    ),
  );
  const body = el('div', { class: 'stack' });
  content.replaceChildren(tabs, body);
  if (tab === 'payments') return paymentsPage(body, token);
  if (tab === 'costs') return companyCostsPage(body, token);
  if (tab === 'policy') return policyPage(body, token);
  if (tab === 'promotions') return promotionsPage(body, token);
  const scopes = [
    ['company', 'Company defaults'],
    ['role', 'Role override'],
    ['employee', 'Employee override'],
  ];
  const scope = routeOption('scope') || 'company';
  const targets =
    scope === 'employee'
      ? roster.map((a) => [a.id, a.name + ' · ' + a.role])
      : [...new Set(roster.map((a) => a.role))].map((v) => [v, v]);
  const target = scope === 'company' ? null : routeOption('target') || targets[0]?.[0];
  const chooser = optionSelect('scope', scopes, scope),
    choice = optionSelect('target', targets, target);
  function move() {
    const params = { tab: 'configuration', scope: chooser.value };
    if (chooser.value === scope && scope !== 'company' && choice.value) params.target = choice.value;
    location.hash = routeTo('settings', params);
  }
  chooser.onchange = move;
  choice.onchange = move;
  const controls = el('div', { class: 'resource-toolbar' }, field('Configuration scope', chooser));
  if (scope !== 'company') controls.append(field(scope === 'role' ? 'Role' : 'Employee', choice));
  body.append(controls);
  if (scope !== 'company' && !target) {
    body.append(empty('No employees available.'));
    return;
  }
  const args = { scope, ...(target && { target }) };
  const config = await api('settings.get', args);
  const effective = await api('settings.effective', scope === 'employee' ? { employeeId: target } : {});
  if (token !== revision) return;
  const affected = roster.filter(
    (a) =>
      a.desiredState !== 'fired' &&
      (scope === 'company' || (scope === 'role' ? a.role.trim().toLowerCase() === target.trim().toLowerCase() : a.id === target)),
  );
  const groups = configurationGroups(scope, config.activities);
  const applied=el('div',{'aria-live':'polite'});
  const adoption=btn('Check rollout',()=>rolloutOverview(affected,applied,adoption));
  const scopeDetails = groups.map(([title, keys, help]) => {
    const values = keys.map(key => {
      const explicit = Object.hasOwn(config.settings, key);
      const value = explicit ? config.settings[key] : scope==='company' ? effective.settings[key] : undefined;
      const display = !explicit && scope!=='company' ? 'Inherited' : settingValue(key, value);
      return [settingTitle(key), display];
    });
    return panel(title, el('div', {class:'resource-body config-values'}, help && sectionNote(help), facts(values)));
  });
  body.append(
    panel(scope === 'company' ? 'Company defaults' : 'Scoped configuration',
      el('div', { class: 'resource-body' },
        workforce ? sectionNote(label(workforce.runtime)+' runtime · '+config.modelIds.length+
          (config.modelIds.length===1?' configured model. Additional profiles require deployment and price verification.':' configured models.')):null,
        sectionNote('Revision ' + config.version + ' · ' + affected.length + ' ' +
          (affected.length === 1 ? 'employee' : 'employees') + ' in this scope.'),
        el('div', { class: 'actions' },
          btn('Edit configuration', () => editScope(args, config, affected, groups), { class: 'primary' }),
          scope === 'company' ? btn('Edit employee preference limits', () => editPreferenceLimits(config)) : null,
          btn('Revision history', () => settingsHistory(args, config.version)),adoption,
          scope === 'employee' ? btn('Effective settings', () => effectiveSettingsDialog(target)) : null),
        applied,scope === 'employee' ? appliedSettings(effective) : null)),
    el('div', {class:'config-overview'}, ...scopeDetails,
      scope === 'company' ? panel('Employee preference limits', el('div', {class:'resource-body config-values'},
        preferenceList(config.settings.preferenceLimits, 'Employees use the configured values.'))) : null),
  );
}

function editScope(args, config, affected, groups) {
  const values = config.settings;
  const inherited = args.scope==='company' ? 'Use default' : 'Inherit';
  function editor(key) {
    const v = values[key];
    const title = settingTitle(key);
    const value = v===undefined ? '' : String(v);
    let control;
    if (key==='xhighModelIds') {
      const list = checks(title,key,config.modelIds.map(id=>[id,id]));
      for (const box of list.querySelectorAll('input')) box.checked = config.xhighModelIds.includes(box.value);
      list.classList.add('config-wide');
      return list;
    }
    if (configDocuments.includes(key))
      control = textControl(key, v, { multiline:true, required:false, max:4000 });
    else if (Object.hasOwn(config.ranges,key)) {
      const [min,max] = config.ranges[key];
      control = textControl(key, v, { type:'number', min, step:'1', required:false });
      control.max = max;
      control.placeholder = args.scope==='company' ? 'Default · ' + config.defaults[key] : inherited;
      const wrapper = field(title, control);
      const helpId = control.getAttribute('aria-labelledby') + '-range';
      wrapper.append(el('small', {id:helpId, class:'field-note'}, min + ' – ' + max));
      control.setAttribute('aria-describedby',helpId);
      return wrapper;
    } else {
      const options = configSwitches.includes(key) ? [['true','Enabled'],['false','Disabled']]
        : (key==='modelId' || key.endsWith('ModelId') ? config.modelIds : config.reasoningEfforts)
          .map(x=>[x, x==='xhigh' ? 'Extra high (xhigh)' : x]);
      if (value && !options.some(([id])=>id===value)) options.push([value, value+' (unavailable)']);
      const fallback = args.scope==='company' && Object.hasOwn(config.defaults,key)
        ? 'Default · '+settingValue(key,config.defaults[key]) : inherited;
      control = optionSelect(key, [['',fallback], ...options], value, false);
    }
    return field(title, control);
  }
  const sections = groups.map(([title,keys,help]) =>
    el('section', {class:'config-group'}, el('h3',{},title), help && sectionNote(help),
      el('div',{class:title==='Guidance' ? 'config-documents' : 'config-controls'}, keys.map(editor))));
  const preview=el('div',{class:'preview-impact','aria-live':'polite'});
  function changes(data) {
    const settings = {};
    for (const [,keys] of groups) {
      for (const key of keys) {
        if (key==='xhighModelIds') {
          const selected = data.getAll(key);
          if (selected.length!==config.xhighModelIds.length || selected.some(id=>!config.xhighModelIds.includes(id)))
            settings[key] = selected;
          continue;
        }
        const value = data.get(key);
        const parsed = value==='' ? null : configSwitches.includes(key) ? value==='true'
          : Object.hasOwn(config.ranges,key) ? Number(value) : value;
        if (parsed!==(values[key] ?? null)) settings[key] = parsed;
      }
    }
    if (!Object.keys(settings).length) throw Error('Change a setting before publishing.');
    return settings;
  }
  const impact=btn('Preview impact',async()=>{
    impact.disabled=true;
    const node=impact.closest('form');
    try {
      if(!node.reportValidity())return;
      const settings=changes(new FormData(node));
      const draft=JSON.stringify(settings);
      preview.replaceChildren(sectionNote('Checking employee overrides…'));
      const rows=[];
      for(let i=0;i<Math.max(1,affected.length);i+=8){
        if(!node.isConnected)return;
        const batch=await api('settings.preview',{...args,expectedVersion:config.version,settings,
          employeeIds:affected.slice(i,i+8).map(a=>a.id)});
        rows.push(...batch.previews);
      }
      if(JSON.stringify(changes(new FormData(node)))===draft) {
        preview.replaceChildren(...previewChanges(rows,settings));
        preview.scrollIntoView({block:'nearest'});
      }
    } catch(error) {
      preview.replaceChildren(el('p',{class:'error'},error.message));
    } finally { impact.disabled=false; }
  });
  form('Publish agent configuration', [
    config.unpriced?.length?el('p',{class:'health-warning'},'Unpriced profiles · '+config.unpriced.join(', ')+'. Using these profiles makes cost estimates incomplete.'):null,
    sectionNote('Clear a field to restore inheritance. Employees adopt changes at the next configuration check.'),
    sectionNote(affected.length>6 ? 'Applies to '+affected.length+' employees, including any paused employees.' :
      affected.length ? 'Applies to ' + affected.map(a=>a.name).join(', ') + '.' : 'No employees in this scope.'),
    ...sections,
    impact,preview,
  ], 'Publish configuration', saveAndClose(async data => {
    await change('settings.update', { ...args, settings:changes(data), expectedVersion:config.version });
  }));
  impact.closest('form').addEventListener('input',()=>preview.replaceChildren());
}
async function settingsHistory(args, version) {
  const list = await collect('settings.history', 'revisions', args);
  const first=list.at(-1);
  const boundary=version>0&&(!first||first.version>1);
  showDialog(
    'Configuration revisions',
    boundary?sectionNote('Current revision '+version+'. '+(first?'Available history begins at revision '+first.version+' on '+date(first.at)+'. ':
      'The current settings were retained without their history. The next edit saves this revision as a baseline. ')+
      'Assessment resets clear earlier history. Missing revisions cannot be restored.'):null,
    resourceList(
      list,
      (r) =>
        el(
          'li',
          { class: 'row' },
          el('strong', {}, 'Revision ' + r.version+(r.baseline?' · Retained baseline':'')),
          sectionNote(date(r.at)),
          facts(Object.entries(r.settings).map(([k,v]) => k === 'preferenceLimits'
            ? ['Employee preference limits', preferenceList(v, 'No adjustable settings.')] : [settingTitle(k), settingValue(k,v)])),
          r.version !== version
            ? btn('Restore revision ' + r.version, () =>
                form(
                  'Restore configuration',
                  [sectionNote('Publish the settings from revision ' + r.version + ' as a new revision.')],
                  'Restore revision',
                  saveAndClose(() =>
                    change('settings.restore', { ...args, revision: r.version, expectedVersion: version }),
                  ),
                ),
              )
            : null,
        ),
      version?'No earlier revisions are available.':'No published revisions yet.',
    ),
  );
}


function preferenceList(values, fallback) {
  const entries = Object.entries(values || {});
  return entries.length ? facts(entries.map(([key,value]) => [
    settingTitle(key),Array.isArray(value) ? value.join(', ') :
      typeof value === 'object' && value ? value.min + ' – ' + value.max : String(value),
  ])) : sectionNote(fallback);
}

function editPreferenceLimits(config) {
  const limits = config.settings.preferenceLimits || {};
  const groups = [['modelId',config.modelIds],['reasoningEffort',config.reasoningEfforts]].map(([key,choices])=>{
    const group = checks('Allowed ' + configFields[key].toLowerCase(),key,choices.map(choice=>[choice,choice]));
    for (const box of group.querySelectorAll('input')) box.checked = limits[key]?.includes(box.value) || false;
    return group;
  });
  for (const [key, [min,max]] of Object.entries(config.ranges)) {
    const controls = ['min','max'].map(bound=>{
      const control=textControl(key+'-'+bound,limits[key]?.[bound],{type:'number',min,step:1,required:false});
      control.max=max;
      return field(bound==='min' ? 'Minimum' : 'Maximum',control);
    });
    groups.push(el('fieldset',{class:'preference-range'},el('legend',{},configFields[key]),...controls));
  }
  form('Employee preference limits',[
    sectionNote('Choose the values employees can set for themselves. Leave a setting empty to keep it owner-managed.'),...groups,
  ],'Publish limits',saveAndClose(async data=>{
    const result={};
    for (const key of ['modelId','reasoningEffort']) {
      const values=data.getAll(key);
      if (values.length) result[key]=values;
    }
    for (const key of Object.keys(config.ranges)) {
      const min=data.get(key+'-min'), max=data.get(key+'-max');
      if (min==='' && max==='') continue;
      if (min==='' || max==='' || Number(min)>Number(max)) throw Error('Enter an ordered minimum and maximum for '+configFields[key]+'.');
      result[key]={min:Number(min),max:Number(max)};
    }
    await change('settings.update',{scope:'company',expectedVersion:config.version,settings:{preferenceLimits:result}});
  }));
}

function appliedSettings(result) {
  const desired = result.desiredVersion || result.version;
  const version = value => value ? el('code',{title:value},value.slice(0,12)) : 'Awaiting first pulse';
  return facts([
    ['Configuration status',!result.appliedVersion ? 'Awaiting first pulse' :
      desired===result.appliedVersion ? 'Applied' : 'Update pending'],
    ['Desired version',version(desired)],['Published at',result.desiredAt && date(result.desiredAt)],
    ['Last applied version',version(result.appliedVersion)],
    ['Applied at',result.appliedAt ? date(result.appliedAt) : null],
  ]);
}

async function effectiveSettingsDialog(employeeId) {
  const [result,own,config]=await Promise.all([
    api('settings.effective',{employeeId}),api('settings.preferences',{employeeId}),api('settings.get',{scope:'company'})]);
  showDialog('Effective settings',sectionNote(nameOf(employeeId)),appliedSettings(result),
    sectionNote(routingHelp + ' ' + profileHelp),
    ...configurationGroups('company',config.activities).map(([title, keys])=>el('section',{class:'config-group config-values'},
      el('h3',{},title),facts(keys.filter(key=>key!=='instructions').map(key=>{
      const [scope,target]=(result.origins[key] || 'default').split('#');
      const source = scope==='employee' ? nameOf(target) : scope==='preferences' ? 'Employee preference' : [scope,target].filter(Boolean).join(' · ');
      return [settingTitle(key),el('div',{},settingValue(key,result.settings[key]),el('small',{class:'field-note'},' · '+label(source)))];
    })))),
    el('h3',{},'Operating instructions'),
    result.instructions?.length ? facts(result.instructions.map(({scope,text})=> {
      const [kind,target]=scope.split('#');
      return [kind==='company' ? 'Company' : kind==='employee' ? nameOf(target) : label(target),el('span',{class:'preserve-lines'},text)];
    })) : sectionNote('No additional operating instructions.'),
    el('h3',{},'Employee preferences'),preferenceList(own.preferences,'No employee preferences saved.'));
}
async function policyPage(body, token) {
  const { policy } = await api('policy.get');
  if (token !== revision) return;
  body.append(
    capacityPanel(),
    panel(
      'Company policy',
      el(
        'div',
        { class: 'resource-body' },
        facts([
          ['CEO promotion approval', policy.allowCeoPromotions ? 'Allowed' : 'Owner approval required'],
          ['Delegate hiring when staffing a team', policy.allowHiringDelegation ? 'Allowed within grant' : 'Promotion required'],
          ['Direct report limit', policy.maxDirectReports],
        ]),
        btn('Edit policy', () => editPolicy(policy), { class: 'primary' }),
      ),
    ),
  );
  body.append(
    panel(
      'Employee hiring grants',
      resourceList(roster, (a) => rowChoice(a.name, a.role, () => employeeAuthority(a.id)), 'No employees.'),
    ),
  );
}
function editPolicy(p) {
  const ceo = el('input', { type: 'checkbox', name: 'allowCeoPromotions' });
  ceo.checked = p.allowCeoPromotions;
  const delegation = el('input', { type: 'checkbox', name: 'allowHiringDelegation' });
  delegation.checked = p.allowHiringDelegation === true;
  form(
    'Company policy',
    [
      field(
        'Maximum direct reports',
        textControl('maxDirectReports', p.maxDirectReports, { type: 'number', min: 1, step: '1' }),
      ),
      el('label', {}, ceo, ' Allow the CEO to approve promotions within policy'),
      el('label', {}, delegation, ' Allow managers to grant limited hiring authority to new reports'),
      sectionNote('Grants specify the project, roles, direct report limit and how many levels can delegate further.'),
    ],
    'Save policy',
    saveAndClose((data) =>
      change('policy.set', {
        maxDirectReports: Number(data.get('maxDirectReports')),
        allowCeoPromotions: data.has('allowCeoPromotions'),
        allowHiringDelegation: data.has('allowHiringDelegation'),
      }),
    ),
  );
}
async function employeeAuthority(employeeId) {
  const { grant, policy } = await api('governance.get', { employeeId });
  const controls = el('div', { class: 'actions' });
  if (grant?.active)
    controls.append(
      btn(
        'Revoke hiring authority',
        () =>
          form(
            'Revoke hiring authority',
            [
              sectionNote(
                'Revoke ' + nameOf(employeeId) + '’s hiring grant. Current work and reports are preserved.',
              ),
            ],
            'Revoke grant',
            async () => {
              await change('grant.revoke', { employeeId });
              await employeeAuthority(employeeId);
            },
          ),
        { class: 'danger' },
      ),
    );
  if (isChiefExecutive(person(employeeId)) && grant && !grant.active)
    controls.append(
      btn('Restore CEO grant', () =>
        form(
          'Restore CEO grant',
          [sectionNote('Restore the CEO’s hiring authority within the current company policy.')],
          'Restore grant',
          async () => {
            await change('grant.restore', { employeeId });
            await employeeAuthority(employeeId);
          },
        ),
      ),
    );
  showDialog(
    'Hiring authority',
    sectionNote(nameOf(employeeId)),
    el('h3', {}, 'Hiring grant'),
    grant
      ? facts([
          ['Status', grant.active ? 'Active' : 'Revoked'],
          ['Project', grant.projectId === '*' ? 'All projects' : grant.projectId],
          ['Permitted roles', grant.roles.includes('*') ? 'All roles' : grant.roles.join(', ')],
          ['Direct report limit', grant.maxDirectReports],
          ['Delegation depth', grant.delegationDepth ?? (isChiefExecutive(person(employeeId))?'Company policy':'No onward grant')],
          ...grantCapacity(employeeId,grant,policy),
        ])
      : sectionNote('Individual contributor. No hiring grant.'),
    controls,
  );
}
async function promotionsPage(body, token) {
  const rows = await collect('promotion.list', 'proposals');
  if (token !== revision) return;
  actions.append(btn('Propose promotion', promotionCandidate, { class: 'primary' }));
  body.append(
    panel(
      'Promotion proposals',
      resourceList(
        rows,
        (p) => rowChoice(nameOf(p.employeeId), p.firstHireCase, () => proposalDialog(p), status(p.status)),
        'No promotion proposals.',
      ),
    ),
  );
}
function promotionCandidate() {
  const people = activeEmployees().filter((a) => !isChiefExecutive(a));
  if (!people.length) {
    showDialog('Propose promotion', empty('A non-CEO employee is needed to propose a promotion.'));
    return;
  }
  form(
    'Select a candidate',
    [
      field(
        'Employee',
        optionSelect(
          'id',
          people.map((a) => [a.id, a.name + ' · ' + a.role]),
        ),
      ),
    ],
    'Continue',
    (data) => promotionForm(data.get('id')),
  );
}
async function promotionForm(employeeId) {
  const [journal, recordedTasks] = await Promise.all([
    api('agenda.history', { employeeId, limit: 24 }),
    collect('task.list', 'tasks', { assigneeId: employeeId, status: 'done' }),
  ]);
  const eligible = (item) => item.evidence?.length && !item.deferral && !item.requestedDirection;
  if (!journal.next && !journal.entries.some(eligible) && !recordedTasks.length) {
    showDialog(
      'Propose promotion',
      sectionNote(nameOf(employeeId)),
      empty('This employee has no work evidence yet.'),
    );
    return;
  }
  const decisions = checks('Decision journal evidence', 'revisions', []);
  let after;
  const earlier = btn('Earlier journal entries', async () => {
    earlier.disabled = true;
    try {
      append(await api('agenda.history', { employeeId, limit: 24, after }));
    } finally {
      earlier.disabled = false;
    }
  });
  function append(page) {
    for (const entry of page.entries.filter(eligible))
      decisions.append(el('label', {}, el('input', { type: 'checkbox', name: 'revisions', value: entry.revision }), entry.decision));
    after = page.next;
    earlier.hidden = !after;
    decisions.hidden = !decisions.querySelector('input');
  }
  append(journal);
  form(
    'Propose promotion',
    [
      sectionNote(nameOf(employeeId)),
      sectionNote('Choose a completed journal entry with a shared file the employee wrote or a recorded commit in this project.'),
      decisions, earlier,
      recordedTasks.length ? checks('Previously reviewed tasks', 'taskIds',
        recordedTasks.map((task) => [task.id, task.title])) : null,
      field('First hire case', textControl('firstHireCase', '', { multiline: true })),
      field('Project ID', textControl('projectId', '')),
      field('Permitted roles, separated by commas', textControl('roles', '')),
      field('Direct report limit', textControl('reports', 1, { type: 'number', min: 1, step: '1' })),
    ],
    'Submit proposal',
    saveAndClose((data) =>
      change('promotion.propose', {
        employeeId,
        evidenceAgendaRevisions: data.getAll('revisions').map(Number),
        evidenceTaskIds: data.getAll('taskIds'),
        firstHireCase: data.get('firstHireCase'),
        projectId: data.get('projectId'),
        roles: data
          .get('roles')
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean),
        maxDirectReports: Number(data.get('reports')),
      }),
    ),
  );
}
function proposalDialog(p) {
  showDialog(
    'Promotion proposal',
    facts([
      ['Candidate', nameOf(p.employeeId)],
      ['Proposed by', nameOf(p.proposedBy)],
      ['Status', label(p.status)],
      ['First hire case', p.firstHireCase],
      ['Project', p.projectId],
      ['Roles', p.roles.join(', ')],
      ['Direct report limit', p.maxDirectReports],
      ['Approved by', p.approvedBy && nameOf(p.approvedBy)],
    ]),
    el('h3', {}, 'Completed work'),
    ...(p.artifacts || []).map((item) => sectionNote(item.ref + (item.fileVersion ? ' · version ' + item.fileVersion : ''))),
    el(
      'div',
      { class: 'actions' },
      ...(p.evidenceAgendaRevisions || []).map((revision) => btn('Journal entry ' + revision,
        () => showAgendaEntry(p.employeeId, revision))),
      ...(p.evidenceTaskIds || []).map((id, i) => btn('Inspect evidence ' + (i + 1), () => showWork('tasks', id))),
    ),
    p.status === 'pending'
      ? btn(
          'Approve promotion',
          () =>
            form(
              'Approve promotion',
              [
                sectionNote(
                  'Grant ' +
                    nameOf(p.employeeId) +
                    ' the project-scoped hiring authority shown in this proposal.',
                ),
              ],
              'Confirm approval',
              saveAndClose(() => change('promotion.approve', { proposalId: p.id })),
            ),
          { class: 'primary' },
        )
      : null,
  );
}

async function paymentsPage(body, token) {
  const requests = await collect('payment.list', 'requests');
  if (revision !== token) return;
  requests.sort((a, b) => (a.status !== 'requested') - (b.status !== 'requested') || b.createdAt.localeCompare(a.createdAt));
  body.append(panel('Payment method requests', resourceList(requests, request =>
    rowChoice(nameOf(request.employeeId), request.reason, () => paymentDialog(request.id), status(request.status)),
    'No employees have requested a payment method.')));
}

const enrollmentLabels = {
  unavailable: 'Enrollment status unavailable', unprovisioned: 'Setup required', awaiting_value: 'Waiting for owner enrollment', enrolled: 'Enrolled', simulated: 'Simulated locally',
};

async function paymentDialog(paymentId) {
  const {request, enrollment} = await api('payment.get', {paymentId});
  const controls = el('div', {class:'actions'});
  function decide(command, title, options = {}) {
    controls.append(btn(title, () => form(title, [sectionNote(request.reason)], title, async () => {
      const currentRevision = revision;
      await change('payment.' + command, {paymentId});
      if (revision !== currentRevision) return;
      await render();
      if (pageName() === 'settings' && routeOption('tab') === 'payments') await paymentDialog(paymentId);
    }), options));
  }
  if (request.status === 'requested') {
    decide('approve', 'Approve request', {class:'primary'});
    decide('decline', 'Decline request');
  } else if (request.status === 'approved') {
    if (enrollment.state === 'unprovisioned') decide('setup', enrollment.provider === 'local' ? 'Simulate enrollment' : 'Create secret slot', {class:'primary'});
    if (enrollment.consoleUrl) controls.append(el('a', {href:enrollment.consoleUrl,target:'_blank',rel:'noopener noreferrer'}, 'Open in Secrets Manager'));
    if (enrollment.state !== 'unprovisioned') controls.append(btn('Refresh enrollment', () => paymentDialog(paymentId)));
    decide('revoke', 'Revoke access', {class:'danger'});
  }
  showDialog('Payment method request', facts([
    ['Requested by', nameOf(request.employeeId)], ['Business reason', request.reason],
    ['Scope', request.projectId || 'Company'], ['Requested', date(request.createdAt)],
    ['Decision', label(request.status)], ['Reference', request.id],
    ...(enrollment ? [['Enrollment',enrollmentLabels[enrollment.state]], ...(enrollment.provider==='aws' ? [['Secret name',enrollment.name]] : [])] : []),
  ]), enrollment?.state === 'awaiting_value' ? sectionNote('Store the payment provider token directly in Secrets Manager, then refresh enrollment.') : null,
    enrollment?.state === 'simulated' ? sectionNote('This local enrollment uses a marker and carries no payment credentials.') : null, controls);
}
