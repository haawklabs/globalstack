// A deliberately broken revision for the rollback check: it never becomes ready.
console.error(JSON.stringify({ event: 'bad-revision.exit' }));
process.exit(1);
