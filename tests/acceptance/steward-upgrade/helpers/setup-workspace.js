const group = await window.api.projectGroups.create({
  name: 'accept',
  parentPath: '/Users/qdm/accept/projects'
})
const workspace = await window.api.folderWorkspaces.create({
  projectGroupId: group.id,
  name: 'acceptance',
  folderPath: '/Users/qdm/accept/projects/acceptance'
})
return { groupId: group.id, workspaceId: workspace.id, key: `folder:${workspace.id}` }
