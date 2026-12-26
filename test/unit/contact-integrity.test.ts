import test from 'node:test';
import assert from 'node:assert/strict';
import { businessMailDomain, exactSentMatch, exactBounceRecipient, hasPublishedContact } from '../../src/contact-integrity.ts';
import { extractEmails, contactLinks } from '../../src/discovery-core.ts';

test('shared mail providers never group unrelated customers as one business', () => {
  assert.equal(businessMailDomain('A@Gmail.com'), '');
  assert.equal(businessMailDomain('bravo@yahoo.co.uk'), '');
  assert.equal(businessMailDomain('sam@acme.example'), 'acme.example');
});
test('an uncertain send reconciles only a unique matching subject, recipient and time', () => {
  const msg = { to_email: 'sam@acme.example', subject: 'CRM audit', body:'Here is our CRM audit proposal and scope.', updated_at: 2000 };
  const item = { id: '1', to: msg.to_email, subject: 'Re: CRM audit', snippet:msg.body, at: 2003 };
  assert.equal(exactSentMatch(msg, [item], new Set())?.id, '1');
  assert.equal(exactSentMatch(msg, [{ ...item, snippet:'Different email with the same subject' }], new Set()), undefined);
  assert.equal(exactSentMatch(msg, [{ ...item, subject:'Unrelated invoice' }], new Set()), undefined);
  assert.equal(exactSentMatch(msg, [{ ...item, at: 2900 }], new Set()), undefined);
  assert.equal(exactSentMatch(msg, [item, {...item,id:'2'}], new Set()), undefined);
  assert.equal(exactSentMatch(msg, [item], new Set(['1'])), undefined);
});
test('bounce recipient is exact, not a partial address or ambiguous multi-recipient guess', () => {
  assert.equal(exactBounceRecipient('550 delivery failed for jo@acme.example', ['jo@acme.example']), 'jo@acme.example');
  assert.equal(exactBounceRecipient('550 for mojo@acme.example', ['jo@acme.example']), undefined);
  assert.equal(exactBounceRecipient('550 for jo@acme.example and sam@acme.example', ['jo@acme.example','sam@acme.example']), undefined);
});
test('contact requires a recorded public source; guesses and unproven legacy addresses are not contactable', () => {
  const p = { contact_email:'sales@acme.example', contact_source_url:'https://acme.example/contact', email_kind:'published' };
  assert.equal(hasPublishedContact(p), true);
  assert.equal(hasPublishedContact({...p,email_kind:'guessed'}), false);
  assert.equal(hasPublishedContact({...p,contact_source_url:''}), false);
  assert.equal(hasPublishedContact({...p,email_kind:''}), false);
  assert.equal(hasPublishedContact({...p,track:'recovery',email_kind:'',contact_source_url:'zoho-mail://inbox/123'}), true);
});
test('script config, comments and examples are not published emails; actual mailto and visible addresses are', () => {
  const html = '<script>var x="growth@acme.example"</script><!-- sales@acme.example --><template>hello@acme.example</template><a href="mailto:partners@acme.example">Email</a><p>maria&#64;acme.example</p>';
  assert.deepEqual(extractEmails(html,'acme.example').map(x=>x.email), ['maria@acme.example','partners@acme.example'].sort((a,b)=>a.localeCompare(b)) /* neither has a preferred role */);
});
test('research follows real same-site contact links and excludes external or hidden links', () => {
  const html = '<a href="/enquiries/business#form">Work with us</a><a href="https://wrong.example/contact">Contact</a><script>"<a href=\\"/fake-contact\\">Contact</a>"</script><a href="/about/team">Our team</a>';
  assert.deepEqual(contactLinks(html,'https://acme.example/'), ['/enquiries/business','/about/team']);
});

import {parseMxResponse} from '../../src/mail-domain.ts';
test('DNS evidence distinguishes domain no-mail from an unknown or configured mailbox domain',()=>{
  assert.equal(parseMxResponse({Status:3}).status,'no_mail');
  assert.equal(parseMxResponse({Status:0,Answer:[{type:15,data:'0 .'}]}).status,'no_mail');
  assert.equal(parseMxResponse({Status:0,Answer:[{type:15,data:'10 mx.example.'}]}).status,'mail_configured');
  assert.equal(parseMxResponse({Status:0,Answer:[]}).status,'unknown');
  assert.equal(parseMxResponse({Status:2}).status,'unknown');
});
