const location = /(?:#L\d+(?:C\d+)?(?:-L?\d+)?|:\d+(?::\d+)?(?:-\d+)?)$/;
const extensions = new Set(
  'ts tsx js jsx mjs cjs json md mdx txt csv py pyi rs go java kt swift c h cpp hpp cs rb php lua sql sh bash zsh ps1 bat cmd yaml yml toml ini cfg xml html css scss vue svelte png jpg jpeg gif svg pdf'.split(
    ' ',
  ),
);

export function pathLike(text: string) {
  const path = text
    .trim()
    .replace(/^(server|device-[a-z0-9-]+):/i, '')
    .replace(location, '');
  if (
    path.length < 2 ||
    path.length > 400 ||
    /\s|[`<>|*?"{}$;,=…]/.test(path) ||
    /^[a-z][\w+.-]+:/i.test(path) ||
    /^[@-]/.test(path) ||
    /^(?:application|audio|font|image|model|multipart|text|video)\/[\w.+-]+$/i.test(path)
  )
    return false;
  if (/(?:^|[\\/])\.{3,}(?:[\\/]|$)/.test(path)) return false;
  const name = path.split(/[\\/]/).filter(Boolean).at(-1);
  if (!name || /^\.+$/.test(name)) return false;
  if (/[\\/]/.test(path)) return !/^\d+$/.test(name);
  return (
    /^\.[\w-]+$/.test(name) ||
    (name.includes('.') && extensions.has(name.split('.').at(-1)!.toLowerCase()))
  );
}

type Node = { type: string; value?: string; url?: string; children?: Node[]; data?: object };

export function remarkPathCode() {
  function visit(node: Node) {
    if (node.type === 'link' || node.type === 'linkReference' || !node.children) return;
    node.children = node.children.map((child) => {
      if (child.type === 'inlineCode' && child.value && pathLike(child.value))
        return {
          type: 'link',
          url: child.value.trim(),
          children: [child],
          data: { hProperties: { dataCodePath: true } },
        };
      visit(child);
      return child;
    });
  }
  return visit;
}
