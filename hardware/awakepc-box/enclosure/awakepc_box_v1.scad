// AwakePC Box v1: size and layout study for our own circuit board. NOT a print file yet.
// The prototype with ready modules (Raspberry Pi, USB capture card, USB SIM stick) is larger;
// its case is ../../awakepc-physical-kvm/enclosure/yaver_kvm_v0.scad.
// Part sizes are common maximum sizes. Replace them with the measured part before making anything.
// openscad -D 'view="open"' -o out.png awakepc_box_v1.scad      view = closed | back | open
view = "closed";
$fn = 64;

box  = [112, 82, 42];  // outside, mm
wall = 2;
r    = 11;
gap  = 1;

cell    = [18.6, 70];       // 18650 with its own protection: diameter, length
pack    = [70, 2*cell[0]+1, cell[0]];
pcb     = [104, 74, 1.6];
lan     = [16, 21.5, 13.5]; // tallest part on the board
screen  = [59, 36, 3];      // 2 inch, 240 x 320, lying on its side
view_mm = [41, 31];

z_pack  = wall + 0.5;
z_pcb   = z_pack + pack[2] + gap;
z_top   = z_pcb + pcb[2];
z_lid   = box[2] - wall;

assert(z_top + lan[2] + gap <= z_lid, "network ports touch the lid");
assert(pack[0] + 2*wall + 2*gap <= box[0], "battery too long");
assert(pack[1] + 2*wall + 2*gap <= box[1], "battery too wide");
assert(pcb[0] + 2*wall + 2*gap <= box[0], "board too long");
assert(pcb[1] + 2*wall + 2*gap <= box[1], "board too wide");

// Back, left to right seen from behind: name, width, height
ports = [["power", 9.5, 3.6], ["hdmi", 15.5, 6], ["lan in", 16, 13.5], ["lan pc", 16, 13.5], ["stick", 9.5, 3.6], ["pc power", 7, 7]];
function w(i) = i < 0 ? 0 : ports[i][1] + w(i-1);
p_gap = (box[0] - 2*r - w(len(ports)-1)) / (len(ports)-1);
assert(p_gap >= 2.5, "ports too close for the plugs");
echo(outside=box, port_gap=p_gap, free_above_lan=z_lid-z_top-lan[2]);

rust=[0.72,0.26,0.10]; cream=[0.965,0.95,0.918]; sand=[0.79,0.75,0.68]; ink=[0.12,0.11,0.10];

module slab(s, r) { linear_extrude(s[2]) translate([r,r]) offset(r) square([s[0]-2*r, s[1]-2*r]); }
module shell(z0, z1) {
  difference() {
    translate([0,0,z0]) slab([box[0],box[1],z1-z0], r);
    translate([wall,wall,wall]) slab([box[0]-2*wall,box[1]-2*wall,box[2]-2*wall], r-wall);
    port_holes();
    translate([-1, 30, z_top]) cube([wall+2, 14, 2.6]);           // SIM slot, left side
    translate([box[0]-wall-1, 36, 18]) rotate([0,90,0]) cylinder(d=9, h=wall+2); // power button, right side
    screen_hole();
  }
}
module port_holes() for (i=[0:len(ports)-1])
  translate([box[0]-r-w(i)-i*p_gap, box[1]-wall-1, z_top]) cube([ports[i][1], wall+2, ports[i][2]]);
module port_fill() color(ink) for (i=[0:len(ports)-1])
  translate([box[0]-r-w(i)-i*p_gap, box[1]-wall-8, z_top]) difference() {
    cube([ports[i][1], 9, ports[i][2]]);
    if (ports[i][2] > 5) translate([1.2,5,1.2]) cube([ports[i][1]-2.4, 9, ports[i][2]-2.4]);
  }
scr = [(box[0]-view_mm[0])/2 - 14, (box[1]-view_mm[1])/2, 0];
module screen_hole() translate([scr[0]-1.5, scr[1]-1.5, box[2]-wall-1]) cube([view_mm[0]+3, view_mm[1]+3, wall+2]);
module screen() {
  color(ink) translate([scr[0]-1.5, scr[1]-1.5, box[2]-1]) cube([view_mm[0]+3, view_mm[1]+3, 0.8]);
  color(cream) translate([scr[0]+4, scr[1]+view_mm[1]-10, box[2]-0.2]) linear_extrude(0.1) text("PC is on", size=5, font="Helvetica:style=Bold");
  color(sand) translate([scr[0]+4, scr[1]+view_mm[1]-19, box[2]-0.2]) linear_extrude(0.1) text("SIM card", size=3.6, font="Helvetica");
  color(sand) translate([scr[0]+4, scr[1]+view_mm[1]-26, box[2]-0.2]) linear_extrude(0.1) text("Own battery", size=3.6, font="Helvetica");
}
module lock_button() color(rust) translate([box[0]-22, box[1]/2, box[2]-0.5]) cylinder(d=15, h=1.8);
module side_button() color(sand) translate([box[0]-wall, 36, 18]) rotate([0,90,0]) cylinder(d=8, h=wall+0.8);
module battery() color([0.30,0.50,0.42]) for (i=[0,1])
  translate([(box[0]-pack[0])/2, (box[1]-pack[1])/2 + cell[0]/2 + i*(cell[0]+1), z_pack+cell[0]/2]) rotate([0,90,0]) cylinder(d=cell[0], h=cell[1]);
module board() {
  color([0.16,0.34,0.28]) translate([(box[0]-pcb[0])/2, (box[1]-pcb[1])/2, z_pcb]) cube(pcb);
  color([0.35,0.35,0.36]) translate([14, 10, z_top]) cube([40, 34, 4.5]);  // compute module
  color([0.62,0.62,0.63]) translate([62, 10, z_top]) cube([30, 30, 3]);    // mobile data module
}
module inside() { battery(); board(); port_fill(); }

if (view == "open") {
  color(cream) shell(0, 14);
  battery();
  translate([0,0,24]) { board(); port_fill(); }
  translate([0,0,56]) { color(cream) shell(box[2]-9, box[2]); screen(); lock_button(); }
} else {
  color(cream) shell(0, box[2]);
  inside(); screen(); lock_button(); side_button();
}
