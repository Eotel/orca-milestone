// Brings an element's children in line with an HTML string, touching only what differs. Elements
// that stay keep their scroll position and hover state, which replacing innerHTML would lose, and
// CSS transitions run on what changes in them. An element with another data-key is something else,
// such as the list of another workspace, so it replaces the old one and shows without a transition.

function patchAttributes(from, to) {
  for (const { name } of [...from.attributes]) {
    if (!to.hasAttribute(name)) from.removeAttribute(name)
  }
  for (const { name, value } of [...to.attributes]) {
    if (from.getAttribute(name) !== value) from.setAttribute(name, value)
  }
}

function keyOf(node) {
  return node.nodeType === 1 ? node.getAttribute('data-key') : null
}

function patchNodes(parent, wanted) {
  const groups = Map.groupBy([...parent.childNodes].reverse(), keyOf)
  const matches = wanted.map((node) => groups.get(keyOf(node))?.pop())
  for (const extras of groups.values()) {
    for (const extra of extras) parent.removeChild(extra)
  }

  let cursor = parent.firstChild
  wanted.forEach((to, index) => {
    const from = matches[index]
    if (!from) {
      parent.insertBefore(to, cursor)
      return
    }
    if (from !== cursor) parent.insertBefore(from, cursor)
    cursor = from.nextSibling
    if (from.nodeType !== to.nodeType || from.nodeName !== to.nodeName) {
      parent.replaceChild(to, from)
    } else if (from.nodeType === 1) {
      patchAttributes(from, to)
      patchNodes(from, [...to.childNodes])
    } else if (from.nodeValue !== to.nodeValue) {
      from.nodeValue = to.nodeValue
    }
  })
}

export function patchChildren(element, html) {
  const template = element.ownerDocument.createElement('template')
  template.innerHTML = html
  patchNodes(element, [...template.content.childNodes])
}
