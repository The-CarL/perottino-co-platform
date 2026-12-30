import assert from 'node:assert/strict';

// This smoke uses the explicitly labeled local fixture, never the hosted cost provider.
export async function checkCostReport(page) {
  const before=page.url();
  let queries=0;
  const watch=req=>{if(new URL(req.url()).pathname==='/api/company/cost.report')queries++;};
  page.on('request',watch);
  try {
    const url=new URL(before);
    url.hash='settings?tab=costs';
    await page.goto(url.href);
    const run=page.getByRole('button',{name:'Run report',exact:true});
    await run.waitFor();
    await page.getByRole('button',{name:'Grant report access',exact:true}).waitFor();
    assert.equal(queries,0);
    // Local fixtures make no model calls. Usage reads must stay independent of billing.
    const usage=page.getByRole('button',{name:'View usage',exact:true});
    await usage.click();
    await page.getByText('No employee model calls recorded',{exact:false}).waitFor();
    assert.equal(queries,0);
    await run.click();
    await page.getByText('Local Cost Explorer fixture',{exact:true}).waitFor();
    await page.getByText('1.2345 USD',{exact:true}).first().waitFor();
    assert.equal(queries,1);
    await page.getByRole('button',{name:'Grant report access',exact:true}).click();
    await page.getByRole('button',{name:'Revoke report access',exact:true}).click();
    await page.getByRole('button',{name:'Grant report access',exact:true}).waitFor();
    assert.equal(queries,1);
  } finally {
    page.off('request',watch);
    await page.goto(before);
  }
}
