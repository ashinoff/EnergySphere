-- Отметка без связи: телефон хранит её и досылает, когда появится сеть.
-- client_id — номер отметки, выданный телефоном: повторная досылка (связь
--             оборвалась после того, как сервер уже принял) не создаёт дубль;
-- taken_at  — когда монтёр отметился на месте (отправлена может быть позже).
ALTER TABLE consumers.visits ADD COLUMN client_id uuid;
ALTER TABLE consumers.visits ADD COLUMN taken_at timestamptz;
CREATE UNIQUE INDEX visits_client ON consumers.visits(created_by, client_id) WHERE client_id IS NOT NULL;
