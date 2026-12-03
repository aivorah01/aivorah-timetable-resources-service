jest.mock('../../services/academicStructure', () => ({
  buildGradesSectionsView: jest.fn(async () => [
    { name: 'Grade 7', sections: [{ name: 'A', classTeacherEmail: 'home@school.test' }] },
  ]),
}));
jest.mock('../../services/resourcesStore', () => ({
  childrenScopes: jest.fn(async () => [{ grade: 'Grade 7', section: 'A' }]),
  listFolders: jest.fn(async () => [
    { id: 'a', name: 'Section A', scope: 'class:["Grade 7","A"]' },
    { id: 'b', name: 'Section B', scope: 'class:["Grade 7","B"]' },
    { id: 'c', name: 'Grade resources', scope: 'Grade 7' },
  ]),
  listFiles: jest.fn(async () => []),
  namesByEmail: jest.fn(async () => new Map()),
  getFolder: jest.fn(async () => ({ id: 'shared', scope: 'school' })),
  createFolder: jest.fn(async () => 'folder-id'),
  getFileScope: jest.fn(async () => 'class:["Grade 7","A"]'),
  remove: jest.fn(async () => 1),
}));

const express = require('express');
const request = require('supertest');
const store = require('../../services/resourcesStore');
const resourceRoutes = require('../../routes/resources');
const scope = 'class:["Grade 7","A"]';

const app = express();
app.use(express.json());
app.use('/resources', (req, _res, next) => {
  const email = req.get('Test-User');
  req.user = { email, school_id: 'school-id', role: email === 'parent@school.test' ? 'parent' : 'teacher' };
  next();
}, resourceRoutes);

test('parents see their section and existing grade resources', async () => {
  const response = await request(app).get('/resources').set('Test-User', 'parent@school.test');
  expect(response.status).toBe(200);
  expect(response.body.folders.map((folder) => folder.name)).toEqual(['Section A', 'Grade resources']);
  expect(store.childrenScopes).toHaveBeenCalledWith('parent@school.test', 'school-id');
});

test('only the homeroom teacher can add or remove items for the section', async () => {
  const create = (email, params = {}) => request(app).post('/resources/folder').set('Test-User', email).send({ name: 'Class work', scope, ...params });
  expect((await create('other@school.test')).status).toBe(403);
  expect((await create('home@school.test', { parentFolderId: 'shared' })).status).toBe(404);
  expect((await create('home@school.test')).status).toBe(201);
  expect(store.createFolder).toHaveBeenCalledWith(expect.objectContaining({ scope }));
  expect((await request(app).delete('/resources/file/a').set('Test-User', 'other@school.test')).status).toBe(404);
  expect((await request(app).delete('/resources/file/a').set('Test-User', 'home@school.test')).status).toBe(200);
});
