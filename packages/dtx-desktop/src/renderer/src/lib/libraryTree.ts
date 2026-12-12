import type { TreeNode } from '../stores/workspaceStore';

export function matchesLibrarySearch(node: TreeNode, term: string): boolean {
	return node.name.toLowerCase().includes(term) || !!node.songTitle?.toLowerCase().includes(term);
}

// A cloud link may point inside a loaded but collapsed folder. Copy only
// the ancestors of that song so unrelated branches retain their state.
export function expandSongParents(nodes: TreeNode[], path: string): TreeNode[] | null {
	for (const node of nodes) {
		if (node.path === path) return nodes;
		if (!node.children.length) continue;
		const children = expandSongParents(node.children, path);
		if (children) {
			return nodes.map((item) =>
				item === node ? { ...node, children, isExpanded: true } : item
			);
		}
	}
	return null;
}
