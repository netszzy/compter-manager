// 前端最小状态容器：S 仍是同一个对象，视图继续按字段读写；set/update 让入口层的更新点集中，
// 后续要加订阅或持久化时不需要再改各视图。
export function createStore(initial) {
  const state = initial;
  return {
    state,
    get(key) { return state[key]; },
    set(key, value) { state[key] = value; return value; },
    update(patch) { Object.assign(state, patch); return state; },
  };
}
