// Root reads messages in the order they were sent.
spec InOrder observes eState {
  start state Watch {
    on eState do (s: tState) {
      var i: int;
      i = 1;
      while (i < sizeof(s.seen)) {
        assert s.seen[i - 1] < s.seen[i], format("root read {0} before {1}", s.seen[i - 1], s.seen[i]);
        i = i + 1;
      }
    }
  }
}

// Fails once every message is read: a witness trace for conformance replay.
spec NotAllRead observes eState, eSpecInit {
  var n: int;
  start state Watch {
    on eSpecInit do (total: int) { n = total; }
    on eState do (s: tState) {
      assert sizeof(s.seen) < n, "every message read";
    }
  }
}
