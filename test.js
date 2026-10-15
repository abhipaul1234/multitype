require('dotenv').config({ path: '.env.local' });
const { createClient } = require('@supabase/supabase-js');
const supabase = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL, process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY);
async function run() {
  const { data: matches } = await supabase.from('matches').select('*').order('created_at', { ascending: false }).limit(1);
  console.log('Match:', matches[0]);
  if (matches[0]) {
    const { data: players } = await supabase.from('match_players').select('*').eq('match_id', matches[0].id);
    console.log('Players:', players);
  }
}
run();
