import { readFile, writeFile } from 'node:fs/promises';

// Keep each module's private bindings isolated and explicitly supply its public interface to the UI.
const read = (name) => readFile(new URL(name, import.meta.url), 'utf8');
const modules = [
  ['protocol', 'MooshimeterProtocol, NODE_TYPES, formatCrc'],
  ['transport', 'WebBleTransport'],
  ['math', 'MATH_OPTIONS, calculateMath, mathRequirement'],
  ['meter', 'MeterSession'],
  ['display', 'formatDisplay, formatFixed'],
  ['plot', 'MeterPlot'],
];
const [page, app, ...sources] = await Promise.all([
  read('./src/page.html'),
  read('./src/app.mjs'),
  ...modules.map(([name]) => read('./src/' + name + '.mjs')),
]);

function withoutExports(source) {
  return source
    .replace(/^import .* from ['"]\.\/math\.mjs['"];\n/gm, '')
    .replace(/^export (?=(?:async )?(?:function|class|const)\b)/gm, '');
}

const script = [
  ...modules.flatMap(([, names], index) => [
    'const { ' + names + ' } = (() => {',
    withoutExports(sources[index]),
    'return { ' + names + ' };',
    '})();',
  ]),
  app.replace(/^import .* from ['"]\.\/(?:protocol|transport|math|meter|display|plot)\.mjs['"];\n/gm, ''),
].join('\n');

if (/<\/script/i.test(script) || /(?:^|\n)\s*(?:import|export)\b/.test(script)) {
  throw new Error('The inline bundle contains unsupported module syntax or an HTML script end tag.');
}
await writeFile(new URL('./index.html', import.meta.url), page.replace(
  '<!-- APP SCRIPT -->',
  () => '<script type="module">\n' + script + '\n</script>',
));
