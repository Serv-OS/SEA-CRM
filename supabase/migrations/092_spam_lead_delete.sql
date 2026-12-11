-- 092 Spam leads are deleted, not kept (SEA request, 11 Dec 2026).
-- Disqualify > "Spam or junk" calls this. It removes the lead and everything only the spam
-- made: its form submission, notes, files list, history, and the contact and address the
-- form created, but only when nothing else uses them (a real customer is never touched).

create or replace function public.delete_spam_lead(p_lead_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_contact uuid;
  v_location uuid;
begin
  if coalesce(public.current_user_role(), '') not in ('editor', 'owner') then
    raise exception 'Not allowed';
  end if;

  select contact_id, location_id into v_contact, v_location from leads where id = p_lead_id;
  if not found then return; end if;

  delete from form_submissions where created_lead_id = p_lead_id;
  delete from crm_activities where subject_type = 'lead' and subject_id = p_lead_id;
  delete from attachments where subject_type = 'lead' and subject_id = p_lead_id;
  delete from associations where (from_type = 'lead' and from_id = p_lead_id) or (to_type = 'lead' and to_id = p_lead_id);
  delete from stage_history where object_type = 'lead' and object_id = p_lead_id;
  delete from leads where id = p_lead_id;

  -- The contact and address go too when the spam was the only thing using them.
  if v_contact is not null
     and not exists (select 1 from associations where (from_type = 'contact' and from_id = v_contact) or (to_type = 'contact' and to_id = v_contact)) then
    begin
      delete from form_submissions where created_contact_id = v_contact;
      delete from crm_activities where subject_type = 'contact' and subject_id = v_contact;
      delete from contacts where id = v_contact;
    exception when foreign_key_violation then null;  -- still used somewhere: keep it
    end;
  end if;

  if v_location is not null
     and not exists (select 1 from associations where (from_type = 'location' and from_id = v_location) or (to_type = 'location' and to_id = v_location)) then
    begin
      delete from locations where id = v_location;
    exception when foreign_key_violation then null;
    end;
  end if;
end;
$$;

revoke all on function public.delete_spam_lead(uuid) from public, anon;
grant execute on function public.delete_spam_lead(uuid) to authenticated;
