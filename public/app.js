const $=s=>document.querySelector(s);let contacts=[],selected=new Set();async function api(url,opts={}){const r=await fetch(url,{headers:{'Content-Type':'application/json'},...opts});const d=await r.json();if(!r.ok)throw Error(d.error||'Request failed');return d}function esc(s=''){return String(s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]))}function updateSelectionUI(){const all=contacts.length>0&&contacts.every(c=>selected.has(String(c.id)));$('#selectionCount').textContent=selected.size+' selected';const btn=$('#selectAll');btn.textContent=all?'Deselect all':'Select all';btn.setAttribute('aria-pressed',all?'true':'false')}$('#selectAll').addEventListener('click',()=>{const all=contacts.length>0&&contacts.every(c=>selected.has(String(c.id)));if(all){contacts.forEach(c=>selected.delete(String(c.id)))}else{contacts.forEach(c=>selected.add(String(c.id)))}$('#contacts').querySelectorAll('button[data-select]').forEach(b=>{const on=selected.has(String(b.dataset.select));b.textContent=on?'Selected ✓':'Select';b.setAttribute('aria-pressed',on?'true':'false');b.classList.toggle('selected',on)});updateSelectionUI()});$('#contacts').addEventListener('click',e=>{const b=e.target.closest('button[data-select]');if(!b)return;const id=String(b.dataset.select);if(selected.has(id)){selected.delete(id);b.textContent='Select';b.setAttribute('aria-pressed','false');b.classList.remove('selected')}else{selected.add(id);b.textContent='Selected ✓';b.setAttribute('aria-pressed','true');b.classList.add('selected')}updateSelectionUI()});$('#logout').addEventListener('click',async()=>{if(!confirm('Log out this WhatsApp account? The saved linked-device session will be cleared, and you will need to scan a QR code again. Your contacts, campaigns and message history will remain.'))return;const button=$('#logout');button.disabled=true;button.textContent='Logging out…';try{await api('/api/logout',{method:'POST'});$('#feedback').textContent='WhatsApp logged out. Scan the new QR code to connect another number.';}catch(e){alert(e.message);}finally{button.textContent='Log out / switch number';refresh();}});
let instanceId = '', contactsVersion = '', activityVersion = '';
let refreshInProgress = false, refreshAgain = false, pollTimer;
let campaignRunning = false;
async function refresh() {
  clearTimeout(pollTimer);
  if (refreshInProgress) { refreshAgain = true; return; }
  refreshInProgress = true;
  try {
    const query = new URLSearchParams({ instance: instanceId, contacts: contactsVersion, activity: activityVersion });
    const dashboard = await api('/api/dashboard?' + query);
    if (instanceId && instanceId !== dashboard.instanceId && dashboard.memoryOnly) {
      $('#feedback').textContent = 'The server restarted and cleared the previous run. Check WhatsApp or your saved results before resending.';
    }
    instanceId = dashboard.instanceId;
    contactsVersion = dashboard.contactsVersion;
    activityVersion = dashboard.activityVersion;
    campaignRunning = dashboard.campaignRunning;
    $('#status').textContent = dashboard.state;
    $('#logout').disabled = !['ready', 'authenticated'].includes(dashboard.state) || campaignRunning;
    $('#qr').innerHTML = dashboard.qr ? '<img alt="WhatsApp QR" src="' + dashboard.qr + '">' :
      (dashboard.state === 'ready' ? 'WhatsApp connected' :
        (dashboard.state === 'logging_out' ? 'Logging out…' : esc(dashboard.error || 'Waiting for WhatsApp…')));
    if (dashboard.contacts) {
      contacts = dashboard.contacts;
      const contactIds = new Set(contacts.map(contact => String(contact.id)));
      selected = new Set([...selected].filter(id => contactIds.has(id)));
      $('#contacts').innerHTML = contacts.map(c => {
        const isSelected = selected.has(String(c.id));
        return '<div class="person"><span>' + esc(c.name) + ' · +' + esc(c.phone) +
          '</span><button type="button" data-select="' + c.id + '" aria-pressed="' + isSelected + '" class="' +
          (isSelected ? 'selected' : '') + '">' + (isSelected ? 'Selected ✓' : 'Select') +
          '</button> <button data-del="' + c.id + '" type="button">Remove</button></div>';
      }).join('') || 'No contacts yet';
      updateSelectionUI();
    }
    if (dashboard.campaigns) {
      $('#campaigns').innerHTML = dashboard.campaigns.map(c =>
        '<div class="item">' + esc(c.name) + ' — ' + esc(c.status) + ' · ' + c.sent + '/' + c.total +
        ' <a href="/api/campaigns/' + encodeURIComponent(c.id) + '/results.csv">Download results CSV</a></div>'
      ).join('') || 'No campaigns yet';
      $('#history').innerHTML = dashboard.messages.map(m =>
        '<div class="item">' + esc(m.name) + ' — ' + esc(m.status) + ' — ' + esc(m.text) + '</div>'
      ).join('') || 'No messages yet';
      if (dashboard.memoryOnly && dashboard.campaigns.length) {
        $('#campaigns').insertAdjacentHTML('afterbegin', '<p class="subtle">Download attempted-recipient results before starting another campaign or leaving this page.</p>');
      }
    }
  } catch {
    $('#status').textContent = 'Server unavailable';
  } finally {
    refreshInProgress = false;
    if (refreshAgain) { refreshAgain = false; void refresh(); }
    else pollTimer = setTimeout(refresh, campaignRunning ? 5000 : 10000);
  }
}
$('#contacts').addEventListener('click', async event => {
  const button = event.target.closest('button[data-del]');
  if (!button) return;
  try {
    await api('/api/contacts/' + encodeURIComponent(button.dataset.del), { method: 'DELETE' });
    refresh();
  } catch (error) {
    alert(error.message);
  }
});
$('#contactForm').onsubmit=async e=>{e.preventDefault();try{await api('/api/contacts',{method:'POST',body:JSON.stringify({name:$('#name').value,phone:$('#phone').value})});e.target.reset();refresh()}catch(x){alert(x.message)}};$('#csv').onchange=async e=>{const f=e.target.files[0];if(!f)return;const lines=(await f.text()).trim().split(/\r?\n/);const header=lines.shift().split(',').map(x=>x.trim().toLowerCase());const rows=lines.map(line=>{const a=line.split(',');return{name:a[header.indexOf('name')]||a[0],phone:a[header.indexOf('phone')]||a[1],optedIn:['true','yes','1'].includes((a[header.indexOf('optedin')]||'').toLowerCase())}});try{const r=await api('/api/contacts/import',{method:'POST',body:JSON.stringify({contacts:rows})});alert((r.replaced ? 'Replaced the contact list with ' : 'Imported ') + r.added + '; skipped ' + r.skipped);refresh()}catch(x){alert(x.message)}e.target.value=''};$('#send').onclick=async()=>{try{if(selected.size===0){$('#feedback').textContent='Select at least one contact first.';return}const ok=confirm('You are about to send this campaign to '+selected.size+' selected contact(s). Confirm that every recipient has explicitly agreed to receive these WhatsApp messages. Continue?');if(!ok)return;const r=await api('/api/campaigns',{method:'POST',body:JSON.stringify({name:$('#campaignName').value,text:$('#message').value,contactIds:[...selected],delaySeconds:Number($('#delay').value),consentConfirmed:true})});$('#feedback').textContent='Campaign queued for '+r.total+' contacts';refresh()}catch(e){$('#feedback').textContent=e.message}};refresh();