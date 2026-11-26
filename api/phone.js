import { phone } from '../server/phone.js';

export default {
  fetch(request) {
    return phone(request, process.env);
  },
};
