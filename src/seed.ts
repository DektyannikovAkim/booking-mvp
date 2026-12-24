import { BookingStore } from './db.js';
import { readConfig } from './config.js';

const config = readConfig(process.env);
const store = new BookingStore(config.path);
try {
  let demo = store.getUserByPhone('+79990000001');
  let admin = demo ? store.getAdminByUser(demo.id) : undefined;
  if (!admin) {
    const created = store.registerAdmin({
      firstName: 'Алексей', lastName: 'Петров', phone: '+79990000001', businessName: 'Студия Демо'
    });
    demo = created.user;
    admin = created.admin;
  }
  store.updateSchedule(admin.user_id, {
    mode: 'group', capacity: 3, timeZone: 'Europe/Moscow',
    days: [1, 2, 3, 4, 5, 6].map(weekday => ({ weekday, start: 540, end: 1080 }))
  });
  console.log('Demo administrator: +79990000001 / code 0000');
  console.log(`Calendar: ${config.publicBaseUrl ?? 'http://127.0.0.1:' + config.port}/b/${admin.slug}`);
} finally { store.close(); }
