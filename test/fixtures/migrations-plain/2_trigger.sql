SET TERM ^ ;

create trigger users_bi for users before insert as
begin
  if (new.created_at is null) then new.created_at = current_timestamp;
end^

SET TERM ; ^
