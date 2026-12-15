// Additive migration: outbound lead IDs and active sequences are left intact.
const INDEX_LEADS = (where) => `
  INSERT INTO crm_accounts(account_key,name,domain,created_at)
  SELECT account_key,account_name,domain,created_at FROM crm_lead_identity l WHERE ${where}
  ON CONFLICT(account_key) DO UPDATE SET
    name=CASE WHEN crm_accounts.name=crm_accounts.domain THEN excluded.name ELSE crm_accounts.name END;
  INSERT INTO crm_contacts(account_id,contact_key,name,email,title)
  SELECT a.id,l.contact_key,l.contact_name,l.email,l.title
  FROM crm_lead_identity l JOIN crm_accounts a ON a.account_key=l.account_key
  WHERE (${where}) AND l.contact_key IS NOT NULL
  ON CONFLICT(account_id,contact_key) DO UPDATE SET
    name=COALESCE(excluded.name,crm_contacts.name),title=COALESCE(excluded.title,crm_contacts.title);
  INSERT INTO crm_lead_links(lead_id,account_id,contact_id)
  SELECT l.id,a.id,c.id FROM crm_lead_identity l JOIN crm_accounts a ON a.account_key=l.account_key
  LEFT JOIN crm_contacts c ON c.account_id=a.id AND c.contact_key=l.contact_key
  WHERE ${where}
  ON CONFLICT(lead_id) DO UPDATE SET account_id=excluded.account_id,contact_id=excluded.contact_id;
`;

export const CRM_SCHEMA = `
CREATE TABLE IF NOT EXISTS crm_accounts(
  id INTEGER PRIMARY KEY, account_key TEXT NOT NULL UNIQUE, name TEXT NOT NULL, domain TEXT, created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS crm_contacts(
  id INTEGER PRIMARY KEY, account_id INTEGER NOT NULL REFERENCES crm_accounts(id),
  contact_key TEXT NOT NULL, name TEXT, email TEXT, title TEXT, UNIQUE(account_id,contact_key)
);
CREATE TABLE IF NOT EXISTS crm_lead_links(
  lead_id INTEGER PRIMARY KEY REFERENCES leads(id) ON DELETE CASCADE,
  account_id INTEGER NOT NULL REFERENCES crm_accounts(id),contact_id INTEGER REFERENCES crm_contacts(id)
);
CREATE INDEX IF NOT EXISTS crm_links_account ON crm_lead_links(account_id);
CREATE INDEX IF NOT EXISTS crm_links_contact ON crm_lead_links(contact_id);
CREATE TABLE IF NOT EXISTS crm_deals(
  id INTEGER PRIMARY KEY, account_id INTEGER NOT NULL REFERENCES crm_accounts(id),
  source_lead_id INTEGER REFERENCES leads(id) ON DELETE SET NULL, source_signal TEXT, source_contact TEXT,
  title TEXT NOT NULL, stage TEXT NOT NULL CHECK(stage IN ('qualified','discovery','proposal','won','lost')),
  owner_id INTEGER NOT NULL REFERENCES users(id),created_by INTEGER NOT NULL REFERENCES users(id),
  amount_cents INTEGER,currency TEXT NOT NULL,expected_close_date TEXT,next_step TEXT,next_step_due TEXT,
  created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS crm_deals_account ON crm_deals(account_id);
CREATE INDEX IF NOT EXISTS crm_deals_owner ON crm_deals(owner_id);
CREATE INDEX IF NOT EXISTS crm_deals_creator ON crm_deals(created_by);
CREATE TABLE IF NOT EXISTS crm_deal_activity(
  id INTEGER PRIMARY KEY,deal_id INTEGER NOT NULL REFERENCES crm_deals(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id),kind TEXT NOT NULL,text TEXT NOT NULL,at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS crm_deal_activity_deal ON crm_deal_activity(deal_id,at);
CREATE VIEW IF NOT EXISTS crm_lead_identity AS SELECT id,created_at,contact_name,email,title,
  lower(NULLIF(trim(domain),'')) AS domain,
  COALESCE(NULLIF(trim(company),''),NULLIF(trim(domain),''),'Unlinked account') AS account_name,
  CASE WHEN NULLIF(trim(domain),'') IS NOT NULL THEN 'domain:' || lower(trim(domain))
       WHEN NULLIF(trim(company),'') IS NOT NULL THEN 'name:' || lower(trim(company))
       ELSE 'lead:' || id END AS account_key,
  CASE WHEN NULLIF(trim(email),'') IS NOT NULL THEN 'email:' || lower(trim(email))
       WHEN NULLIF(trim(contact_name),'') IS NOT NULL THEN 'lead:' || id END AS contact_key
  FROM leads;
CREATE TRIGGER IF NOT EXISTS crm_index_new_lead AFTER INSERT ON leads BEGIN
  ${INDEX_LEADS('l.id=NEW.id')}
END;
CREATE TRIGGER IF NOT EXISTS crm_index_edited_lead AFTER UPDATE OF company,domain,contact_name,title,email ON leads BEGIN
  ${INDEX_LEADS('l.id=NEW.id')}
  DELETE FROM crm_contacts WHERE contact_key IN ('email:' || lower(trim(OLD.email)), 'lead:' || OLD.id)
    AND NOT EXISTS(SELECT 1 FROM crm_lead_links WHERE contact_id=crm_contacts.id);
END;
CREATE TRIGGER IF NOT EXISTS crm_clear_deleted_source BEFORE DELETE ON leads BEGIN
  UPDATE crm_deals SET source_contact=NULL,source_signal=NULL WHERE source_lead_id=OLD.id;
END;
CREATE TRIGGER IF NOT EXISTS crm_clear_deleted_contact AFTER DELETE ON leads BEGIN
  DELETE FROM crm_contacts WHERE contact_key IN ('email:' || lower(trim(OLD.email)), 'lead:' || OLD.id)
    AND NOT EXISTS(SELECT 1 FROM crm_lead_links WHERE contact_id=crm_contacts.id);
END;
`;

export const CRM_BACKFILL = INDEX_LEADS('l.id IN (SELECT id FROM leads WHERE NOT EXISTS (SELECT 1 FROM crm_lead_links x WHERE x.lead_id=leads.id))');
