import { apiService } from "../services/api";
import { escapeHtml } from "../utils/escapeHtml";
import { onPageLeave } from "../utils/pageCleanup";

export function createFriendsSection(): HTMLElement {
  const container = document.createElement("div");
  container.className = "friends-section";

  // Title
  const title = document.createElement("h2");
  title.className = "friends-title";
  title.textContent = "FRIENDS LIST";
  container.appendChild(title);

  // Add/Search Friend UI
  const addFriendSection = document.createElement("div");
  addFriendSection.className = "add-friend-section";
  const searchInput = document.createElement("input");
  searchInput.type = "text";
  searchInput.placeholder = "Search users by username...";
  searchInput.className = "search-friend-input";
  const searchBtn = document.createElement("button");
  searchBtn.className = "primary-button";
  searchBtn.textContent = "Search";
  addFriendSection.appendChild(searchInput);
  addFriendSection.appendChild(searchBtn);
  container.appendChild(addFriendSection);

  // Search results
  const searchResults = document.createElement("div");
  searchResults.className = "search-results";
  container.appendChild(searchResults);

  searchBtn// @ts-ignore
          .onclick = () => {
    const query = searchInput.value.trim();
    if (!query) {
      searchResults.innerHTML = "<div class='search-empty'>Enter a username to search.</div>";
      return;
    }
    searchResults.innerHTML = "Searching...";
    apiService.users.searchForFriends().then((res) => {
      const users = res.data?.users || [];
      const filtered = users.filter((u: any) => u.username.toLowerCase().includes(query.toLowerCase()));
      if (filtered.length === 0) {
        searchResults.innerHTML = "<div class='search-empty'>No users found.</div>";
      } else {
        searchResults.innerHTML = "";
        filtered.forEach((user: any) => {
          const userCard = document.createElement("div");
          userCard.className = "search-user-card";
          userCard.innerHTML = `
            <span class='search-username'>${escapeHtml(user.username)}</span>
            <button class='primary-button'>Send Friend Request</button>
          `;
          userCard.querySelector(".primary-button")!// @ts-ignore
          .onclick = () => {
            apiService.users.addFriends(parseInt(user.id)).then((res) => {
              showMessage(res.error || res.data?.message || "Request sent!");
              loadPendingRequests();
            });
          };
          searchResults.appendChild(userCard);
        });
      }
    });
  };

  // Friends List
  const friendsList = document.createElement("div");
  friendsList.className = "friends-list";
  container.appendChild(friendsList);

  // Pending Requests
  const pendingSection = document.createElement("div");
  pendingSection.className = "pending-requests-section";
  const pendingTitle = document.createElement("h3");
  pendingTitle.textContent = "Friend Requests";
  pendingSection.appendChild(pendingTitle);
  const pendingList = document.createElement("div");
  pendingList.className = "pending-list";
  pendingSection.appendChild(pendingList);
  container.appendChild(pendingSection);

  // Search and load friends with real-time status
  // "5m ago" style text for an offline friend's last activity
  function lastSeenText(lastSeen: string | undefined): string {
    if (!lastSeen) return '';
    const minutes = Math.floor((Date.now() - new Date(lastSeen).getTime()) / 60000);
    if (isNaN(minutes)) return '';
    if (minutes < 1) return 'Just now';
    if (minutes < 60) return `${minutes}m ago`;
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return `${hours}h ago`;
    return `${Math.floor(hours / 24)}d ago`;
  }

  // Loads can overlap (auto refresh, accepting a request...). Only the most
  // recent one may draw the list, so friends never show up twice.
  let friendsLoadId = 0;
  async function loadFriends() {
    const loadId = ++friendsLoadId;
    const res = await apiService.users.getMyProfile();
    const friends = res.data?.user?.friends || [];
    let statuses: any[] = [];
    if (friends.length > 0 && res.data?.user?.id) {
      try {
        const statusRes = await (apiService.users as any).currentStatus(res.data.user.id);
        statuses = statusRes.data?.friends || [];
      } catch (error) {
        console.error('Could not load friend statuses:', error);
      }
    }
    if (loadId !== friendsLoadId) return;

    friendsList.innerHTML = "";
    if (friends.length === 0) {
      friendsList.innerHTML = `<div class='no-friends'>No friends yet. Start by adding some friends!</div>`;
      return;
    }
    friends.forEach((friend: any) => {
      const status = statuses.find((sf: any) => sf.id === friend.id);
      const online = status?.current_status === 'online';
      const statusClass = online ? 'status-online' : 'status-offline';
      const seen = online ? '' : lastSeenText(status?.last_seen);

      const friendCard = document.createElement("div");
      friendCard.className = "friend-card";
      friendCard.innerHTML = `
            <div class="friend-info">
              <div class="friend-avatar">
                <img src="/uploads/${escapeHtml(friend.avatar || 'default.jpg')}" alt="${escapeHtml(friend.username)}" class="friend-avatar-img" />
                <div class="status-indicator ${statusClass}"></div>
              </div>
              <div class="friend-details">
                <span class="friend-username">${escapeHtml(friend.username)}</span>
                <div class="friend-status-container">
                  <span class="friend-status ${statusClass}">${online ? 'Online' : 'Offline'}</span>
                  ${seen ? `<span class="last-seen">${seen}</span>` : ''}
                </div>
              </div>
            </div>
            <button type="button" class="remove-friend-btn">Remove</button>
          `;
      friendCard.querySelector(".remove-friend-btn")?.addEventListener('click', () => removeFriend(friend.id));
      friendsList.appendChild(friendCard);
    });
  }

  // Load pending requests
  // Create sent requests section once
  const sentSection = document.createElement("div");
  sentSection.className = "sent-requests-section";
  const sentTitle = document.createElement("h3");
  sentTitle.textContent = "Sent Friend Requests";
  sentSection.appendChild(sentTitle);
  const sentList = document.createElement("div");
  sentList.className = "sent-list";
  sentSection.appendChild(sentList);
  container.appendChild(sentSection);

  let requestsLoadId = 0;
  function loadPendingRequests() {
    const loadId = ++requestsLoadId;
    apiService.users.listRequests().then((res) => 
      {
      if (loadId !== requestsLoadId) return;
      pendingList.innerHTML = "";
      let pending = [];
      if (Array.isArray(res.data?.pendingRequests)) 
      {
        pending = res.data.pendingRequests;
      } else if (Array.isArray(res.data?.pendingRequests?.pendingRequests)) {
        pending = res.data.pendingRequests.pendingRequests;
      }
      if (pending.length > 0) {
        pending.forEach((req: any) => {
          const reqCard = document.createElement("div");
          reqCard.className = "pending-card";
          reqCard.innerHTML = `
            <span>From: ${escapeHtml(req.sender_username)} </span>
            <button class="accept-btn">Accept</button>
            <button class="reject-btn">Reject</button>
          `;
          reqCard.querySelector(".accept-btn")!// @ts-ignore
          .onclick = () => respondToRequest(req.id, "accepted");
          reqCard.querySelector(".reject-btn")!// @ts-ignore
          .onclick = () => respondToRequest(req.id, "rejected");
          pendingList.appendChild(reqCard);
        });
      } else {
        pendingList.innerHTML = "<div class='no-pending'>No friend requests.</div>";
      }
    });
    // Update sent requests section only (do not create again)
    apiService.users.listSentRequests().then((res) => {
      if (loadId !== requestsLoadId) return;
      sentList.innerHTML = "";
      const sent = res.data?.sentRequests || [];
      if (sent.length > 0) {
        sent.forEach((req: any) => {
          const sentCard = document.createElement("div");
          sentCard.className = "sent-card";
          sentCard.innerHTML = `<span>To: ${escapeHtml(req.receiver_username)} </span> <span class='sent-status'>Pending</span>`;
          sentList.appendChild(sentCard);
        });
      } else {
        sentList.innerHTML = "<div class='no-sent'>No sent requests.</div>";
      }
    });
  }

  // Remove friend
  function removeFriend(friendId: number) {
    apiService.users.removeFriend(friendId).then((res) => {
      showMessage(res.error || "Friend removed successfully.");
      loadFriends();
    });
  }

  // Respond to request
  function respondToRequest(requestId: number, action: string) {
    apiService.users.sendRequestResponse(requestId, action).then((res) => {
      showMessage(res.error || res.data?.message || "Response sent!");
      loadPendingRequests();
      loadFriends();
    });
  }

  // Helper: show message
  function showMessage(msg: string) {
    let msgBar = document.querySelector('.custom-message-bar') as HTMLElement;
    if (!msgBar) {
      msgBar = document.createElement('div');
      msgBar.className = 'custom-message-bar';
      document.body.appendChild(msgBar);
    }
    msgBar.textContent = msg;
    msgBar.style.display = 'block';
    setTimeout(() => {
      msgBar.style.display = 'none';
    }, 2500);
  }

  // Refresh friends' online status every 30 seconds while this section is shown
  const statusRefreshInterval = window.setInterval(() => {
    if (!container.isConnected) {
      stopStatusRefresh();
      return;
    }
    loadFriends();
  }, 30000);
  function stopStatusRefresh() {
    clearInterval(statusRefreshInterval);
  }
  onPageLeave(stopStatusRefresh);

  // Initial load
  loadFriends();
  loadPendingRequests();
  

  return container;
}
