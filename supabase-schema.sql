create table if not exists bookings (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  email text not null,
  phone text,
  address text not null,
  date date,
  time_window text,
  task_description text not null,
  category text,
  price numeric not null,
  status text not null default 'pending_payment', -- pending_payment | paid | cancelled
  stripe_session_id text,
  created_at timestamptz not null default now()
);

create index if not exists bookings_status_idx on bookings (status);
create index if not exists bookings_date_idx on bookings (date);
