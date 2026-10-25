const assert = require('node:assert/strict');
const { test } = require('node:test');
const model = import('../public/tree-model.mjs');

function fixture(BackupTree) {
    return new BackupTree({ a: [-1,-2,3], C: 5, S: 60, c: {
        '/docs': { a: [-1,-2,3], C: 3, S: 30, c: {
            'first.txt': { a: [-1,2,3], s: 10 },
            '/nested': { a: [-1,-2,3], C: 1, S: 20, c: null },
        } },
        'root.txt': { a: [-1,2], s: 30 },
    } }, [null,'2026-10-22-020000','2026-10-23-020000','2026-10-24-020000']);
}

test('client selection includes lazy directories without fetching their descendants', async () => {
    const { BackupTree } = await model;
    const tree = fixture(BackupTree);
    const docs = tree.nodes.get('docs/');
    tree.setSelected(docs,true);
    assert.deepEqual(tree.summary().paths,['docs/']);
    assert.equal(tree.summary().count,4);
    assert.equal(tree.summary().size,30);
    assert.equal(tree.selectionState(tree.nodes.get('docs/nested/')),'checked');
    assert.equal(tree.nodes.get('docs/nested/').children,null);
    tree.setOpen(docs,true); tree.collapseAll();
    assert.deepEqual(tree.summary().paths,['docs/']);
});

test('excluding a child splits the selected ancestor, and selecting it again reunites the directory', async () => {
    const { BackupTree } = await model;
    const tree = fixture(BackupTree);
    const docs = tree.nodes.get('docs/'), file = tree.nodes.get('docs/first.txt');
    tree.setSelected(docs,true); tree.setSelected(file,false);
    assert.deepEqual(tree.summary().paths,['docs/nested/']);
    assert.equal(tree.selectionState(docs),'mixed');
    tree.setSelected(file,true);
    assert.deepEqual(tree.summary().paths,['docs/']);
    tree.clearSelection();
    assert.deepEqual(tree.summary().paths,[]);
    assert.equal(tree.selectionState(docs),'none');
});

test('archive compatibility intersects whole selected paths and treats negative indices as version changes', async () => {
    const { BackupTree, intersectArchives } = await model;
    assert.deepEqual(intersectArchives([{data:{a:[-1,2,-3]}},{data:{a:[1,-3,4]}}]),[3,1]);
    const tree = fixture(BackupTree);
    tree.setSelected(tree.nodes.get('docs/first.txt'),true);
    tree.setSelected(tree.nodes.get('root.txt'),true);
    assert.deepEqual(tree.summary().archives,[2,1]);
    tree.nodes.get('root.txt').data.a = [-4];
    assert.deepEqual(tree.summary().archives,[]);
});

test('lazy loads deduplicate requests, inherit ancestor selection, and can retry after errors', async () => {
    const { BackupTree } = await model;
    const tree = fixture(BackupTree), node = tree.nodes.get('docs/nested/');
    tree.setSelected(tree.nodes.get('docs/'),true);
    let calls = 0;
    const loader = async path => {
        calls++; assert.equal(path,'docs/nested/');
        await new Promise(resolve => setTimeout(resolve,5));
        return {c:{'résumé #?.txt':{a:[-1,2,3],s:20}}};
    };
    await Promise.all([tree.load(node,loader),tree.load(node,loader)]);
    assert.equal(calls,1);
    const child = tree.nodes.get('docs/nested/résumé #?.txt');
    assert.equal(tree.selectionState(child),'checked');
    tree.setSelected(child,false);
    assert.deepEqual(tree.summary().paths,['docs/first.txt']);
    const retry = fixture(BackupTree), pending = retry.nodes.get('docs/nested/');
    await assert.rejects(retry.load(pending,async () => {throw Error('offline');}));
    assert.equal(pending.loading,false);
    assert.equal(pending.children,null);
    await retry.load(pending,loader);
    assert.equal(pending.children.length,1);
});

test('root selection never sends an empty restore path and its checkbox can be cleared', async () => {
    const { BackupTree } = await model;
    const tree = fixture(BackupTree);
    tree.setSelected(tree.root,true);
    assert.deepEqual(tree.summary().paths,['docs/','root.txt']);
    assert.equal(tree.selectionState(tree.root),'checked');
    tree.setSelected(tree.root,false);
    assert.deepEqual(tree.summary().paths,[]);
    assert.equal(tree.selectionState(tree.root),'none');
});

test('filtering searches loaded nodes with ancestry, preserving expansion state and safe names', async () => {
    const { BackupTree } = await model;
    const tree = fixture(BackupTree);
    assert.equal(tree.visibleRows().length,2);
    const result = tree.visibleRows({query:'first.txt'});
    assert.deepEqual(result.map(row => row.node.path),['docs/','docs/first.txt']);
    assert.equal(result[1].depth,1);
    assert.equal(tree.nodes.get('docs/').open,false);
    assert.equal(tree.visibleRows().length,2);
    assert.deepEqual(tree.visibleRows({query:'not present'}),[]);
    const data = JSON.parse('{"a":[-1],"c":{"/constructor":{"a":[-1],"c":{"__proto__":{"a":[-1],"s":1}}}}}');
    const names = new BackupTree(data,[null,'2026-10-24-020000']);
    assert.ok(names.nodes.get('constructor/__proto__'));
});

test('a 100000-file directory has a bounded row window, including its final file', async () => {
    const { BackupTree, virtualWindow, scrollForRow } = await model;
    const data = {a:[-1],c:Object.fromEntries(Array.from({length:100000},(_,i) => [`file-${String(i).padStart(6,'0')}`,{a:[-1],s:i}]))};
    const tree = new BackupTree(data,[null,'2026-10-24-020000']);
    const rows = tree.visibleRows();
    assert.equal(rows.length,100000);
    assert.strictEqual(tree.visibleRows(),rows);
    for (const index of [0,50000,99999]) {
        const win = virtualWindow(rows.length,scrollForRow(index,rows.length,600),600);
        assert.ok(win.end-win.start < 100);
        assert.ok(index>=win.start && index<win.end);
        assert.equal(win.before+(win.end-win.start)*24+win.after,rows.length*24);
    }
    const last = virtualWindow(rows.length,Infinity,600);
    assert.equal(rows[last.end-1].node.name,'file-099999');
});

test('virtual scrolling reaches millions of rows without exceeding browser height limits', async () => {
    const { virtualWindow, scrollForRow, encodePath, workingDate } = await model;
    const count = 7000000;
    for (const index of [0,3500000,count-1]) {
        const win = virtualWindow(count,scrollForRow(index,count,600),600);
        assert.ok(win.end-win.start<100);
        assert.ok(index>=win.start && index<win.end);
        assert.ok(win.before+(win.end-win.start)*24+win.after<=8000000);
    }
    assert.deepEqual(virtualWindow(0,0,600),{start:0,end:0,before:0,after:0});
    assert.equal(encodePath('docs/sub dir/résumé #?.txt'),'docs/sub%20dir/r%C3%A9sum%C3%A9%20%23%3F.txt');
    assert.equal(workingDate('2026-10-24-020000').toISOString(),'2026-10-23T20:00:00.000Z');
});

test('filtered ancestors can be collapsed and reopened without changing the regular tree view', async () => {
    const { BackupTree } = await model;
    const tree = fixture(BackupTree), searchCollapsed = new Set(['docs/']);
    assert.deepEqual(tree.visibleRows({query:'first.txt',searchCollapsed}).map(row=>row.node.path),['docs/']);
    searchCollapsed.clear();
    assert.deepEqual(tree.visibleRows({query:'first.txt',searchCollapsed}).map(row=>row.node.path),['docs/','docs/first.txt']);
    assert.equal(tree.visibleRows().length,2);
});

test('UI text and job links keep archive filenames and log identifiers inert', async () => {
    const { esc, validHandle, bytes } = await import('../public/ui.mjs');
    assert.equal(esc('<img src=x onerror="alert(1)">\'&'),'&lt;img src=x onerror=&quot;alert(1)&quot;&gt;&#39;&amp;');
    assert.equal(validHandle('../config.js'),false);
    assert.equal(validHandle('1'.repeat(32)),true);
    assert.equal(validHandle('javascript:alert(1)'),false);
    assert.equal(bytes(0),'0 B');
    assert.equal(bytes(1024),'1 KiB');
});

test('status polling survives browser back/forward caching and stops on final navigation', async t => {
    const { pollStatus } = await import('../public/ui.mjs');
    const oldDocument = globalThis.document, oldWindow = globalThis.window;
    const document = new EventTarget(), window = new EventTarget();
    const target = {classList:{toggle(){}},textContent:''};
    document.hidden = false;
    document.getElementById = () => target;
    globalThis.document = document; globalThis.window = window;
    t.after(() => {
        if (oldDocument === undefined) delete globalThis.document; else globalThis.document = oldDocument;
        if (oldWindow === undefined) delete globalThis.window; else globalThis.window = oldWindow;
    });
    let requests = 0, received = 0, cleared = false;
    t.mock.method(globalThis,'fetch',async () => { requests++; return Response.json({backups:{backup:1},state:[]}); });
    t.mock.method(globalThis,'setInterval',() => 42);
    t.mock.method(globalThis,'clearInterval',id => { assert.equal(id,42); cleared = true; });
    const refresh = pollStatus(() => { received++; });
    const settle = () => new Promise(resolve => setImmediate(resolve));
    await settle();
    assert.equal(received,1);
    const cached = new Event('pagehide');
    Object.defineProperty(cached,'persisted',{value:true});
    window.dispatchEvent(cached);
    assert.equal(cleared,false);
    window.dispatchEvent(new Event('pageshow'));
    await settle();
    assert.equal(received,2);
    window.dispatchEvent(new Event('pagehide'));
    assert.equal(cleared,true);
    await refresh();
    assert.equal(requests,2);
});
