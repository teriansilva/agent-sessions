const q = new URLSearchParams(location.search);
document.documentElement.dataset.theme = q.get('theme') || 'dark';
document.documentElement.dataset.motion = 'reduced';
if (q.get('mobile')) document.body.classList.add('mobile');
