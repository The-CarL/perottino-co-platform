import { existsSync } from 'node:fs';

const shell = '/usr/bin/chromium-headless-shell';

function checkAddress(address) {
  let url;
  try {url = new URL(address);} catch {throw new Error('Provide a valid test URL.');}
  const local = ['127.0.0.1','[::1]','localhost'].includes(url.hostname);
  if (url.username || url.password || !(url.protocol === 'https:' || (local && url.protocol === 'http:')))
    throw new Error('Use HTTPS or loopback HTTP without embedded credentials.');
}

// Separate storage and cookies per tester. One lazily launched Chromium per
// resident. No remote debugger, saved profiles or JS evaluation in the worker.
export function createWorkspaceBrowser(env) {
  const tabs = new Map();
  let launching, closed = false;
  async function launch() {
    const {chromium,devices} = await import('playwright-core');
    const browser = await chromium.launch({env,headless:true,timeout:10_000,
      handleSIGINT:false,handleSIGTERM:false,handleSIGHUP:false,
      ...(existsSync(shell) && {executablePath:shell})});
    return {browser,devices};
  }
  function instance() {
    if (!launching) {
      const current = launching = launch();
      const clear = () => { if (launching === current) launching = undefined; };
      current.then(({browser}) => browser.once('disconnected',clear),clear);
    }
    return launching;
  }
  function status([name,tab]) {
    const state = tab.busy ? 'busy' : !tab.page || tab.page.isClosed() ? 'disconnected' : 'open';
    return {name,device:tab.device,state};
  }
  async function run(op,[name,arg,value],save) {
    if (!/^[\w-]{1,48}$/.test(name ?? '')) throw new Error('Use a short browser name.');
    let tab = tabs.get(name);
    if (tab?.busy) throw new Error('That browser is busy. Check list before retrying.');
    if (op === 'open') {
      if (tab) return {...status([name,tab]),created:false};
      checkAddress(arg);
      if (value && !['desktop','mobile'].includes(value)) throw new Error('Use mobile or desktop.');
      if (tabs.size >= 8) throw new Error('Close unused browsers first.');
      tab = {address:arg,device:value || 'desktop'};
      tabs.set(name,tab);
    }
    if (!tab) throw new Error('Unknown browser. Check list before resuming.');
    tab.busy = true;
    try {
      if (op === 'close') {
        await tab.context?.close();
        tabs.delete(name);
        if (!tabs.size && launching) await (await launching).browser.close();
        return {name,closed:true};
      }
      if (op === 'open') {
        const {browser,devices} = await instance();
        if (closed) throw new Error();
        tab.context = await browser.newContext(tab.device === 'mobile' ? devices['Pixel 5'] : {viewport:{width:1280,height:800}});
        tab.context.setDefaultTimeout(6000);
      }
      if (op === 'open' || op === 'reopen') {
        if (op === 'reopen' && arg) checkAddress(arg);
        await tab.page?.close();
        tab.page = await tab.context.newPage();
        await tab.page.goto(arg || tab.address,{waitUntil:'domcontentloaded'});
      } else if (op === 'reload') await tab.page.reload({waitUntil:'domcontentloaded'});
      else if (op === 'read') return {name,text:(await tab.page.locator(arg || 'body').innerText()).slice(0,8000)};
      else if (op === 'click') await tab.page.locator(arg).click();
      else if (op === 'fill') await tab.page.locator(arg).fill(value);
      else if (op === 'wait') await tab.page.locator(arg).waitFor({state:'visible'});
      else if (op === 'image' && arg?.endsWith('.png')) {
        const png = await tab.page.screenshot();
        if (closed) throw new Error();
        return {name,file:save(arg,png)};
      }
      else throw new Error();
      return {name,device:tab.device,operation:op,ok:true};
    } catch (error) {
      // Playwright diagnostics often contain page text, input values or URLs.
      if (op === 'open' && !tab.context) tabs.delete(name);
      const reason = error.name === 'TimeoutError' ? 'timed out' : 'failed';
      throw new Error('Browser operation ' + reason + '. Check list and read the page before repeating any action.');
    } finally {tab.busy = false;}
  }
  return {run,list:() => Array.from(tabs,status),async close() {
    closed = true;
    const active = await launching?.catch(() => undefined);
    await active?.browser.close();
    tabs.clear();
  }};
}
